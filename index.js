const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const { v4: uuidv4 } = require("uuid");
// Importar módulo de base de datos
const database = require('./database');
const { db } = database; // Extraer db para queries directas

const app = express();
const server = http.createServer(app);

// Configurar Socket.IO con CORS
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  transports: ['polling', 'websocket'],
  allowEIO3: true,
  pingTimeout: 60000,
  pingInterval: 25000
});

app.use(cors());
app.use(express.json());

// Configurar tipos MIME correctos
app.use((req, res, next) => {
  if (req.path.endsWith('.js')) {
    res.type('application/javascript');
  } else if (req.path.endsWith('.html')) {
    res.type('text/html');
  }
  next();
});

// Servir archivos estáticos
app.use(express.static(".")); // Sirve desde la raíz
app.use(express.static("public")); // También desde public

// ✅ NUEVO: Ruta de redirección para QR cortos
app.get('/m/:codigo', (req, res) => {
  const codigo = req.params.codigo.toUpperCase();
  res.redirect(`/index_cliente.html?mesa=${codigo}`);
});

// =====================================================
// ESTADO Y CACHÉ OPTIMIZADO
// =====================================================

// =====================================================
// ESTADO TEMPORAL (Migración gradual a SQLite)
// =====================================================

const state = {
  // ZONAS: Migrado a SQLite ✅
  // MESAS: Migrado a SQLite ✅
  // MOZOS: Migrado a SQLite ✅
  // MÓDULOS: Migrado a SQLite ✅
  // ENCUESTAS: Migrado a SQLite ✅
  alertas: []       // Híbrido: persiste en SQLite, se carga a memoria al iniciar
};

// Índices en memoria para búsquedas O(1) - se reconstruyen desde SQLite
const indices = {
  mesasPorId: new Map(),
  mozosPorId: new Map(),
  zonasPorId: new Map()
  // MÓDULOS: Se accede directo con database.modulos.obtenerPorId()
};

// Función para reconstruir índices
function reconstruirIndices() {
  // Mesas ahora vienen de SQLite
  try {
    const mesas = database.mesas.obtenerTodas();
    const mesasFormateadas = mesas.map(m => ({
      id: m.mesa_id,
      codigo: m.codigo,
      numero: m.numero,
      capacidad: m.capacidad,
      zona: m.zona_nombre || '',
      zona_id: m.zona_id,
      estado: m.estado,
      activa: m.activa === 1,
      mozo_asignado_id: m.mozo_asignado_id
    }));
    indices.mesasPorId = new Map(mesasFormateadas.map(m => [m.id, m]));
  } catch (error) {
    console.error('Error al reconstruir índices de mesas:', error);
    indices.mesasPorId = new Map();
  }

  // Mozos ahora vienen de SQLite
  try {
    const mozos = database.mozos.obtenerTodos();
    const mozosFormateados = mozos.map(m => ({
      id: m.mozo_id,
      nombre: m.nombre,
      estado: m.estado,
      activo: m.activo === 1,
      zona_id: m.zona_id,
      mesa_actual: null,
      alertas_activas: m.alertas_activas || 0,
      cola: [],
      mesas_asignadas: JSON.parse(m.mesas_asignadas || '[]'),
      reasignaciones_realizadas: m.reasignaciones_realizadas || 0
    }));
    indices.mozosPorId = new Map(mozosFormateados.map(m => [m.id, m]));
  } catch (error) {
    console.error('Error al reconstruir índices de mozos:', error);
    indices.mozosPorId = new Map();
  }

  // Zonas ahora vienen de SQLite
  try {
    const zonas = database.zonas.obtenerTodas();
    indices.zonasPorId = new Map(zonas.map(z => [z.id, z]));
  } catch (error) {
    console.error('Error al reconstruir índices de zonas:', error);
    indices.zonasPorId = new Map();
  }  
}


// =====================================================
// GESTIÓN DE CONEXIONES WEBSOCKET
// =====================================================

const conexiones = {
  clientes: new Map(),    // mesa_id -> socket
  mozos: new Map(),       // mozo_id -> socket
  modulos: new Map(),     // modulo_id -> socket
  admins: new Set()       // Set de sockets de admin
};

io.on('connection', (socket) => {
  console.log(`✅ Nueva conexión: ${socket.id}`);

  // Registrar cliente (comensal)
  socket.on('registrar_cliente', ({ mesa_id, sesion_id }) => {
    conexiones.clientes.set(mesa_id, socket);
    socket.mesa_id = mesa_id;
    socket.sesion_id = sesion_id;
    socket.tipo = 'cliente';

    console.log(`👤 Cliente registrado - Mesa ${mesa_id}`);
    console.log(`🔍 Socket guardado en conexiones.clientes con key: ${mesa_id}`);
    console.log(`🔍 Total clientes conectados: ${conexiones.clientes.size}`);

    // NUEVO: Enviar confirmación al cliente
    socket.emit('registro_confirmado', { 
      mesa_id, 
      sesion_id,
      mensaje: 'Registro exitoso' 
    });

    // ✅ Enviar estado actual de alertas de esa mesa y sesión
    const alertasDeMesa = state.alertas.filter(a => 
      a.mesa_id === mesa_id && 
      a.sesion_id === sesion_id &&
      a.estado !== 'cancelada' &&
      a.estado !== 'atendida'
    );

    if (alertasDeMesa.length > 0) {
      const alertaEnriquecida = enrichAlertaConMozo(alertasDeMesa[0]);
      socket.emit('alerta_actualizada', alertaEnriquecida);
      console.log(`📤 Alerta activa enviada al cliente de mesa ${mesa_id}`);
    }
  });

  // Registrar mozo
  socket.on('registrar_mozo', ({ mozo_id }) => {
    conexiones.mozos.set(mozo_id, socket);
    socket.mozo_id = mozo_id;
    socket.tipo = 'mozo';

    console.log(`\n👨‍💼 MOZO REGISTRADO:`);
    console.log(`   ID: ${mozo_id}`);
    console.log(`   Socket ID: ${socket.id}`);

    // ✅ DEBUG: Verificar estado completo
    console.log(`\n🔍 DEBUG - Estado al registrar mozo:`);
    console.log(`   Total alertas en memoria: ${state.alertas.length}`);
    console.log(`   Mozos en índice: ${indices.mozosPorId.size}`);
    console.log(`   Mozo existe en índice: ${indices.mozosPorId.has(mozo_id)}`);

    // Mostrar TODAS las alertas en memoria
    if (state.alertas.length > 0) {
      console.log(`\n   📋 Alertas en memoria:`);
      state.alertas.forEach((a, i) => {
        console.log(`   ${i + 1}. Mesa ${a.mesa_id} - Mozo: ${a.mozo_asignado || 'sin asignar'} - Estado: ${a.estado}`);
      });
    }

    // ✅ Filtrar alertas del mozo
    const alertasDelMozo = state.alertas.filter(a => 
      a.mozo_asignado === mozo_id && 
      (a.estado === 'pendiente' || a.estado === 'en_atencion' || a.estado === 'aceptada')
    );

    console.log(`\n   🎯 Alertas para ${mozo_id}: ${alertasDelMozo.length}`);

    if (alertasDelMozo.length > 0) {
      alertasDelMozo.forEach(a => {
        console.log(`     - Mesa ${a.mesa_numero || a.mesa_id}: ${a.tipo} (${a.estado})`);
      });
    }

    // ✅ Enriquecer cada alerta con info del mozo
    const alertasEnriquecidas = alertasDelMozo.map(a => enrichAlertaConMozo(a));

    console.log(`\n   📋 Alertas enriquecidas: ${alertasEnriquecidas.length}`);
    if (alertasEnriquecidas.length > 0) {
      alertasEnriquecidas.forEach(a => {
        console.log(`     - Mesa ${a.mesa_numero}: mozo_nombre = ${a.mozo_nombre || 'NULL'}`);
      });
    }

    socket.emit('alertas_actualizadas', alertasEnriquecidas);

    console.log(`   📤 Enviadas ${alertasEnriquecidas.length} alertas a ${mozo_id}\n`);
  });

  // Registrar módulo
  socket.on('registrar_modulo', ({ modulo_id }) => {
    conexiones.modulos.set(modulo_id, socket);
    socket.modulo_id = modulo_id;
    socket.tipo = 'modulo';

    console.log(`📦 Módulo registrado - ${modulo_id}`);
  });

  // Registrar admin
  socket.on('registrar_admin', () => {
    conexiones.admins.add(socket);
    socket.tipo = 'admin';

    console.log(`👔 Admin registrado`);
  });

  // Desconexión
  socket.on('disconnect', () => {
    if (socket.tipo === 'cliente' && socket.mesa_id) {
      conexiones.clientes.delete(socket.mesa_id);
      console.log(`👋 Cliente desconectado - Mesa ${socket.mesa_id}`);
    } else if (socket.tipo === 'mozo' && socket.mozo_id) {
      conexiones.mozos.delete(socket.mozo_id);
      console.log(`👋 Mozo desconectado - ${socket.mozo_id}`);
    } else if (socket.tipo === 'modulo' && socket.modulo_id) {
      conexiones.modulos.delete(socket.modulo_id);
      console.log(`👋 Módulo desconectado - ${socket.modulo_id}`);
    } else if (socket.tipo === 'admin') {
      conexiones.admins.delete(socket);
      console.log(`👋 Admin desconectado`);
    }
  });
});

// =====================================================
// FUNCIONES DE EMISIÓN WEBSOCKET
// =====================================================

function notificarCliente(mesa_id, evento, datos) {
  console.log(`📤 Intentando notificar cliente - Mesa: ${mesa_id}, Evento: ${evento}`);
  console.log(`🔍 ¿Cliente conectado? ${conexiones.clientes.has(mesa_id)}`);

  const socket = conexiones.clientes.get(mesa_id);
  if (socket) {
    console.log(`✅ Enviando evento "${evento}" al cliente de mesa ${mesa_id}`);
    socket.emit(evento, datos);
  } else {
    console.log(`❌ No hay cliente conectado para mesa ${mesa_id}`);
    console.log(`🔍 Clientes conectados:`, Array.from(conexiones.clientes.keys()));
  }
}

function notificarMozo(mozo_id, evento, datos) {
  const socket = conexiones.mozos.get(mozo_id);
  if (socket) {
    socket.emit(evento, datos);
  }
}

function notificarModulo(modulo_id, evento, datos) {
  const socket = conexiones.modulos.get(modulo_id);
  if (socket) {
    socket.emit(evento, datos);
  }
}

function notificarAdmins(evento, datos) {
  conexiones.admins.forEach(socket => {
    socket.emit(evento, datos);
  });
}

function notificarTodos(evento, datos) {
  io.emit(evento, datos);
}

// =====================================================
// FUNCIONES AUXILIARES OPTIMIZADAS
// =====================================================

function enrichAlertaConMozo(alerta) {
  if (!alerta) return null;

  // Si no tiene mozo asignado, devolver la alerta tal cual
  if (!alerta.mozo_asignado) {
    return {
      ...alerta,
      mozo_nombre: null,
      mozo_zona_id: null
    };
  }

  // Buscar info del mozo en los índices
  const mozo = indices.mozosPorId.get(alerta.mozo_asignado);

  if (!mozo) {
    console.warn(`⚠️ Mozo ${alerta.mozo_asignado} no encontrado en índices`);
    return {
      ...alerta,
      mozo_nombre: 'Mozo no encontrado',
      mozo_zona_id: null
    };
  }

  // Devolver alerta enriquecida con datos del mozo
  return {
    ...alerta,
    mozo_nombre: mozo.nombre,
    mozo_zona_id: mozo.zona_id
  };
}

function contarAlertasEnCola(mozo_id) {
  return state.alertas.filter(a => 
    a.mozo_asignado === mozo_id && 
    a.estado === 'pendiente'
  ).length;
}

function encontrarMozoDisponible(mesa_id, zona_id, mozoPreferido = null) {
  const zona = indices.zonasPorId.get(zona_id);
  const maxCola = zona ? zona.max_alertas_cola : 5;

  // 1. Si hay mozo preferido y tiene espacio
  if (mozoPreferido) {
    const mozo = indices.mozosPorId.get(mozoPreferido);
    if (mozo && mozo.activo && contarAlertasEnCola(mozo.id) < maxCola) {
      return mozo;
    }
  }

  // 2. Mozos de la misma zona con espacio
  const mozosDeZona = Array.from(indices.mozosPorId.values()).filter(m => 
    m.activo && 
    m.zona_id === zona_id &&
    contarAlertasEnCola(m.id) < maxCola
  );

  if (mozosDeZona.length > 0) {
    return mozosDeZona.reduce((prev, curr) => {
      const cargaPrev = prev.alertas_activas + contarAlertasEnCola(prev.id);
      const cargaCurr = curr.alertas_activas + contarAlertasEnCola(curr.id);
      return cargaCurr < cargaPrev ? curr : prev;
    });
  }

  // 3. Mozos de otras zonas SOLO si están libres o casi libres
  const mozosInterZona = Array.from(indices.mozosPorId.values()).filter(m => {
    if (!m.activo) return false;
    if (m.zona_id === zona_id) return false; // ✅ NUEVO: Excluir zona original

    const alertasEnCola = contarAlertasEnCola(m.id);

    // Permitir SOLO si están libres o casi libres
    return (m.alertas_activas === 0) || 
           (m.alertas_activas === 1 && alertasEnCola === 0);
  });

  if (mozosInterZona.length > 0) {
    return mozosInterZona.reduce((prev, curr) => {
      const cargaPrev = prev.alertas_activas + contarAlertasEnCola(prev.id);
      const cargaCurr = curr.alertas_activas + contarAlertasEnCola(curr.id);
      return cargaCurr < cargaPrev ? curr : prev;
    });
  }

  // ✅ 4. NUEVO: SOBRECARGAR mozos de la ZONA ORIGINAL (aunque estén llenos)
  const todosMozosZona = Array.from(indices.mozosPorId.values()).filter(m => 
    m.activo && m.zona_id === zona_id
  );

  if (todosMozosZona.length > 0) {
    console.log(`⚠️ Sobrecargando mozos de zona ${zona ? zona.nombre : zona_id} (sin espacio disponible)`);
    return todosMozosZona.reduce((prev, curr) => {
      const cargaPrev = prev.alertas_activas + contarAlertasEnCola(prev.id);
      const cargaCurr = curr.alertas_activas + contarAlertasEnCola(curr.id);
      return cargaCurr < cargaPrev ? curr : prev;
    });
  }

  // 5. ÚLTIMO RECURSO: cualquier mozo activo de CUALQUIER zona
  const todosMozos = Array.from(indices.mozosPorId.values()).filter(m => m.activo);

  if (todosMozos.length > 0) {
    console.log(`🆘 ÚLTIMO RECURSO: asignando a cualquier mozo activo (sin mozos en zona original)`);
    return todosMozos.reduce((prev, curr) => {
      const cargaPrev = prev.alertas_activas + contarAlertasEnCola(prev.id);
      const cargaCurr = curr.alertas_activas + contarAlertasEnCola(curr.id);
      return cargaCurr < cargaPrev ? curr : prev;
    });
  }

  return null;
}

// ✅ NUEVA FUNCIÓN: Buscar mozo SOLO para reasignación
function encontrarMozoParaReasignacion(mesa_id, zona_id, mozoExcluir) {
  const zona = indices.zonasPorId.get(zona_id);

  // 1. Mozos de la misma zona que estén libres o casi libres
  const mozosDeZonaLibres = Array.from(indices.mozosPorId.values()).filter(m => {
    if (!m.activo) return false;
    if (m.zona_id !== zona_id) return false;
    if (m.id === mozoExcluir) return false;

    const alertasEnCola = contarAlertasEnCola(m.id);

    // ✅ SOLO mozos libres o casi libres
    return (m.alertas_activas === 0) || 
           (m.alertas_activas === 1 && alertasEnCola === 0);
  });

  if (mozosDeZonaLibres.length > 0) {
    return mozosDeZonaLibres.reduce((prev, curr) => {
      const colaPrev = contarAlertasEnCola(prev.id);
      const colaCurr = contarAlertasEnCola(curr.id);

      if (colaCurr < colaPrev) return curr;
      if (colaPrev < colaCurr) return prev;

      return prev.alertas_activas < curr.alertas_activas ? prev : curr;
    });
  }

  // 2. Mozos de otras zonas que estén libres o casi libres
  const mozosInterZonaLibres = Array.from(indices.mozosPorId.values()).filter(m => {
    if (!m.activo) return false;
    if (m.id === mozoExcluir) return false;

    const alertasEnCola = contarAlertasEnCola(m.id);

    // ✅ SOLO mozos libres o casi libres
    return (m.alertas_activas === 0) || 
           (m.alertas_activas === 1 && alertasEnCola === 0);
  });

  if (mozosInterZonaLibres.length > 0) {
    return mozosInterZonaLibres.reduce((prev, curr) => {
      const colaPrev = contarAlertasEnCola(prev.id);
      const colaCurr = contarAlertasEnCola(curr.id);

      if (colaCurr < colaPrev) return curr;
      if (colaPrev < colaCurr) return prev;

      return prev.alertas_activas < curr.alertas_activas ? prev : curr;
    });
  }

  // 3. No hay mozos disponibles para reasignación
  return null;
}

function asignarMozoAAlerta(alerta, mesa_id, zona_id, mozoPreferido = null) {
  const zona = indices.zonasPorId.get(zona_id);
  const mesa = indices.mesasPorId.get(mesa_id);
  const maxCola = zona ? zona.max_alertas_cola : 5;

  // ✅ NUEVO: Logging para debug
  console.log(`\n🔍 ASIGNANDO ALERTA - Mesa ${mesa?.numero || '?'} - Tipo: ${alerta.tipo}`);
  console.log(`   Zona: ${zona?.nombre || 'Sin zona'} - Modo: ${zona?.modo || '?'}`);

  // Mostrar estado actual de mozos ANTES de asignar
  const todosLosMozos = Array.from(indices.mozosPorId.values()).filter(m => m.activo);
  console.log(`   Estado de mozos ANTES de asignar:`);
  todosLosMozos.forEach(m => {
    const enCola = contarAlertasEnCola(m.id);
    const enZona = m.zona_id === zona_id ? '✓' : '✗';
    console.log(`   ${enZona} ${m.nombre}: ${m.alertas_activas} activa(s), ${enCola} en cola`);
  });

  // ✅ En modo asignación automática con mozo asignado
  if (zona && zona.modo === 'asignacion_automatica' && mesa && mesa.mozo_asignado_id) {
    const mozoAsignado = indices.mozosPorId.get(mesa.mozo_asignado_id);
    if (mozoAsignado && mozoAsignado.activo) {
      const alertasEnCola = contarAlertasEnCola(mozoAsignado.id);

      // ✅ Si tiene espacio, asignar normalmente
      if (alertasEnCola < maxCola) {
        alerta.mozo_asignado = mozoAsignado.id;
        if (mozoAsignado.alertas_activas === 0) {
          alerta.estado = 'en_atencion';
          mozoAsignado.alertas_activas = 1;
          // Persistir en SQLite
          database.mozos.actualizar(mozoAsignado.id, { alertas_activas: 1 });
        } else {
          alerta.estado = 'pendiente';
        }
        console.log(`✅ [ASIGNACIÓN-AUTO] Alerta asignada a mozo de mesa: ${mozoAsignado.nombre} (${alertasEnCola + 1}/${maxCola})`);
        return mozoAsignado;
      } else {
        // ✅ NUEVO: Si está lleno, buscar ayuda PERO si no hay, volver al mozo asignado
        console.log(`⚠️ [ASIGNACIÓN-AUTO] Mozo ${mozoAsignado.nombre} está lleno (${alertasEnCola}/${maxCola}), buscando ayuda...`);
        const mozoAyuda = encontrarMozoDisponible(mesa_id, zona_id, null);

        // Si encontró ayuda válida, usarla
        if (mozoAyuda && mozoAyuda.id !== mozoAsignado.id) {
          alerta.mozo_asignado = mozoAyuda.id;
          if (mozoAyuda.alertas_activas === 0) {
            alerta.estado = 'en_atencion';
            mozoAyuda.alertas_activas = 1;
            // Persistir en SQLite
            database.mozos.actualizar(mozoAyuda.id, { alertas_activas: 1 });
          } else {
            alerta.estado = 'pendiente';
          }
          console.log(`✅ [ASIGNACIÓN-AUTO] Ayuda encontrada: ${mozoAyuda.nombre}`);
          return mozoAyuda;
        } else {
          // ✅ NO hay ayuda válida → SOBRECARGAR al mozo asignado
          alerta.mozo_asignado = mozoAsignado.id;
          alerta.estado = 'pendiente';
          console.log(`🔴 [ASIGNACIÓN-AUTO] Sin ayuda disponible, sobrecargando a ${mozoAsignado.nombre} (${alertasEnCola + 1}/${maxCola})`);
          return mozoAsignado;
        }
      }
    }
  }

  // Si no es modo asignación o mozo asignado inactivo, usar lógica normal
  const mozo = encontrarMozoDisponible(mesa_id, zona_id, mozoPreferido);

  if (mozo) {
    alerta.mozo_asignado = mozo.id;

    if (mozo.alertas_activas === 0) {
      alerta.estado = 'en_atencion';
      mozo.alertas_activas = 1;
      // Persistir en SQLite
      database.mozos.actualizar(mozo.id, { alertas_activas: 1 });
    } else {
      alerta.estado = 'pendiente';
    }

    // ✅ NUEVO: Logging después de asignar
    const enCola = contarAlertasEnCola(mozo.id);
    console.log(`✅ [MODO-${zona?.modo?.toUpperCase() || 'DESCONOCIDO'}] Alerta asignada: ${mozo.nombre} (${mozo.alertas_activas} activa(s), ${enCola} en cola)\n`);

    return mozo;
  }

  console.log(`❌ No se encontró mozo disponible\n`);
  return null;
}

function redistribuirAlertasDeMozo(mozo_id) {
  const mozo = indices.mozosPorId.get(mozo_id);
  if (!mozo) return;

  const alertasDelMozo = state.alertas.filter(a => 
    a.mozo_asignado === mozo_id && 
    (a.estado === 'en_atencion' || a.estado === 'aceptada' || a.estado === 'pendiente')
  );

  if (alertasDelMozo.length === 0) {
    mozo.alertas_activas = 0;
    // Persistir en SQLite
    database.mozos.actualizar(mozo_id, { alertas_activas: 0 });
    return;
  }

  console.log(`   📋 Redistribuyendo ${alertasDelMozo.length} alerta(s)...`);

  // ✅ PASO 1: Separar alertas por prioridad
  const alertasEnAtencion = alertasDelMozo.filter(a => 
    a.estado === 'en_atencion' || a.estado === 'aceptada'
  );
  const alertasPendientes = alertasDelMozo.filter(a => 
    a.estado === 'pendiente'
  );

  console.log(`      ${alertasEnAtencion.length} en atención, ${alertasPendientes.length} pendientes`);

  // ✅ PASO 2: Buscar mozos disponibles en la zona
  const zona = indices.zonasPorId.get(mozo.zona_id);
  const maxCola = zona ? zona.max_alertas_cola : 5;

  let mozosZonaConEspacio = Array.from(indices.mozosPorId.values()).filter(m => {
    if (!m.activo) return false;
    if (m.id === mozo_id) return false;
    if (m.zona_id !== mozo.zona_id) return false;

    const enCola = contarAlertasEnCola(m.id);
    return enCola < maxCola;
  });

  // ✅ PASO 3: Buscar mozos libres/casi libres de otras zonas SOLO si no hay espacio en zona
  let mozosInterZonaLibres = [];

  if (mozosZonaConEspacio.length === 0) {
    mozosInterZonaLibres = Array.from(indices.mozosPorId.values()).filter(m => {
      if (!m.activo) return false;
      if (m.id === mozo_id) return false;
      if (m.zona_id === mozo.zona_id) return false;

      const enCola = contarAlertasEnCola(m.id);

      return (m.alertas_activas === 0) || 
             (m.alertas_activas === 1 && enCola === 0);
    });
  }

  // ✅ PASO 4: Combinar mozos disponibles (zona primero, luego inter-zona)
  let mozosDisponibles = [...mozosZonaConEspacio, ...mozosInterZonaLibres];

  // ✅ PASO 5: Si no hay mozos disponibles, buscar cualquier mozo activo de la zona
  if (mozosDisponibles.length === 0) {
    mozosDisponibles = Array.from(indices.mozosPorId.values()).filter(m => 
      m.activo && m.id !== mozo_id && m.zona_id === mozo.zona_id
    );
  }

  // ✅ PASO 6: Si aún no hay, buscar cualquier mozo activo
  if (mozosDisponibles.length === 0) {
    mozosDisponibles = Array.from(indices.mozosPorId.values()).filter(m => 
      m.activo && m.id !== mozo_id
    );
  }

  // ✅ PASO 7: Si no hay mozos, cancelar alertas
  if (mozosDisponibles.length === 0) {
    console.log(`   ⚠️ No hay mozos disponibles, cancelando alertas...`);

    alertasDelMozo.forEach(a => {
      a.estado = 'cancelada';
      notificarCliente(a.mesa_id, 'alerta_cancelada', { 
        alerta_id: a.id,
        razon: 'No hay mozos disponibles' 
      });
    });
    mozo.alertas_activas = 0;
    return;
  }

  console.log(`   🎯 Mozos disponibles: ${mozosDisponibles.map(m => {
    const enZona = m.zona_id === mozo.zona_id ? '✓' : '✗';
    return `${enZona} ${m.nombre}`;
  }).join(', ')}`);

  // ✅ PASO 8: Redistribuir alertas PRIORIZANDO las que estaban en atención
  const todasLasAlertas = [...alertasEnAtencion, ...alertasPendientes];

  todasLasAlertas.forEach((alerta, index) => {
    // ✅ CRÍTICO: Filtrar solo mozos de la zona CON ESPACIO primero
    const mozosZona = mozosDisponibles.filter(m => m.zona_id === mozo.zona_id);
    const mozosOtraZona = mozosDisponibles.filter(m => m.zona_id !== mozo.zona_id);

    // Ordenar mozos de la zona por carga
    if (mozosZona.length > 0) {
      mozosZona.sort((a, b) => {
        const cargaA = a.alertas_activas + contarAlertasEnCola(a.id);
        const cargaB = b.alertas_activas + contarAlertasEnCola(b.id);
        return cargaA - cargaB;
      });
    }

    // Ordenar mozos de otra zona por carga
    if (mozosOtraZona.length > 0) {
      mozosOtraZona.sort((a, b) => {
        const cargaA = a.alertas_activas + contarAlertasEnCola(a.id);
        const cargaB = b.alertas_activas + contarAlertasEnCola(b.id);
        return cargaA - cargaB;
      });
    }

    // ✅ Elegir mozo: primero intentar zona, luego otra zona
    let mozoDestino;

    if (mozosZona.length > 0) {
      const mozoZona = mozosZona[0];
      const enColaZona = contarAlertasEnCola(mozoZona.id);

      // Si el mozo de la zona tiene espacio, usarlo
      if (enColaZona < maxCola) {
        mozoDestino = mozoZona;
      } else if (mozosOtraZona.length > 0) {
        // Si no tiene espacio, ir a otra zona
        mozoDestino = mozosOtraZona[0];
      } else {
        // Si no hay otra opción, sobrecargar al de la zona
        mozoDestino = mozoZona;
      }
    } else {
      // No hay mozos en la zona, usar otra zona
      mozoDestino = mozosOtraZona[0];
    }

    const estabaEnAtencion = (alerta.estado === 'en_atencion' || alerta.estado === 'aceptada');

    alerta.mozo_asignado = mozoDestino.id;
    alerta.aceptada_en = null;

    // Si el mozo está libre Y la alerta estaba en atención
    if (mozoDestino.alertas_activas === 0 && estabaEnAtencion) {
      alerta.estado = 'en_atencion';
      mozoDestino.alertas_activas = 1;
      // Persistir en SQLite
      database.mozos.actualizar(mozoDestino.id, { alertas_activas: mozoDestino.alertas_activas });
    } else {
      alerta.estado = 'pendiente';
    }

    // Notificar nuevo mozo
    notificarMozo(mozoDestino.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

    // Notificar cliente del cambio
    notificarCliente(alerta.mesa_id, 'alerta_actualizada', enrichAlertaConMozo(alerta));

    // ✅ NUEVO: Notificar admins de actualización
    notificarAdmins('alerta_actualizada', enrichAlertaConMozo(alerta));

    // Logging
    const mesa = indices.mesasPorId.get(alerta.mesa_id);
    const enZona = mozoDestino.zona_id === mozo.zona_id ? '✓ zona' : '✗ inter-zona';
    const cargaActual = mozoDestino.alertas_activas + contarAlertasEnCola(mozoDestino.id);
    console.log(`   🔄 Mesa ${mesa?.numero || '?'} (${alerta.tipo}) → ${mozoDestino.nombre} [${alerta.estado}] (${enZona}, carga: ${cargaActual})`);
  });

  mozo.alertas_activas = 0;

  // ✅ NUEVO: Notificar admins de actualización de mozos
  notificarAdmins('mozos_actualizados', {});

  // ✅ Logging de estado final
  console.log(`\n📊 Estado final después de redistribución:`);
  const mozosActualizados = Array.from(indices.mozosPorId.values()).filter(m => 
    m.activo && mozosDisponibles.some(d => d.id === m.id)
  );

  mozosActualizados.forEach(m => {
    const enCola = contarAlertasEnCola(m.id);
    const enZona = m.zona_id === mozo.zona_id ? '(misma zona)' : '(otra zona)';
    console.log(`   ${m.nombre}: ${m.alertas_activas} activa(s), ${enCola} en cola ${enZona}`);
  });
  console.log('');
}

function asignarMesasAutomaticamente(zona_id) {
  const zona = indices.zonasPorId.get(zona_id);
  if (!zona || zona.modo !== 'asignacion_automatica') return;

  const mozosActivos = Array.from(indices.mozosPorId.values()).filter(m => 
    m.activo && m.zona_id === zona_id
  );

  // Si no hay mozos, desasignar todas las mesas
  if (mozosActivos.length === 0) {
    const mesasDeZona = Array.from(indices.mesasPorId.values()).filter(m => m.zona_id === zona_id);
    mesasDeZona.forEach(mesa => {
      mesa.mozo_asignado_id = null;
      // Persistir en SQLite
      database.mesas.actualizar(mesa.id, { mozo_asignado_id: null });
    });
    reconstruirIndices();
    console.log(`⚠️ No hay mozos en zona ${zona.nombre}, todas las mesas sin asignar`);
    return;
  }

  const mesasDeZona = Array.from(indices.mesasPorId.values()).filter(m => 
    m.zona_id === zona_id && m.activa
  );

  // Ordenar mesas por ID para mantener consistencia
  mesasDeZona.sort((a, b) => a.id.localeCompare(b.id));

  console.log(`\n🔄 ASIGNACIÓN INCREMENTAL EN ZONA ${zona.nombre}:`);
  console.log(`   Mozos activos: ${mozosActivos.map(m => m.nombre).join(', ')}`);
  console.log(`   Mesas activas: ${mesasDeZona.map(m => m.numero).join(', ')}\n`);

  // ✅ ASIGNACIÓN INCREMENTAL: Solo asignar mesas que NO tienen mozo
  let mesasReasignadas = 0;

  mesasDeZona.forEach(mesa => {
    // Si la mesa YA tiene un mozo asignado y ese mozo está activo, NO reasignar
    if (mesa.mozo_asignado_id) {
      const mozoActual = indices.mozosPorId.get(mesa.mozo_asignado_id);

      if (mozoActual && mozoActual.activo && mozoActual.zona_id === zona_id) {
        console.log(`   ✓ Mesa ${mesa.numero} → ${mozoActual.nombre} (sin cambios)`);
        return; // Mantener asignación actual
      }
    }

    // Si llegamos aquí, la mesa NO tiene mozo o el mozo no está disponible
    // Encontrar el mozo con MENOS mesas asignadas
    const mesasPorMozo = mozosActivos.map(mozo => {
      const mesasAsignadas = mesasDeZona.filter(m => m.mozo_asignado_id === mozo.id).length;
      return { mozo, cantidad: mesasAsignadas };
    });

    const mozoConMenosMesas = mesasPorMozo.reduce((prev, curr) => 
      curr.cantidad < prev.cantidad ? curr : prev
    );

    mesa.mozo_asignado_id = mozoConMenosMesas.mozo.id;
    // Persistir en SQLite
    database.mesas.actualizar(mesa.id, { mozo_asignado_id: mozoConMenosMesas.mozo.id });
    mesasReasignadas++;

    console.log(`   📌 Mesa ${mesa.numero} → ${mozoConMenosMesas.mozo.nombre} (nueva asignación)`);
  });

  // Actualizar mesas_asignadas de cada mozo
  mozosActivos.forEach(mozo => {
    mozo.mesas_asignadas = mesasDeZona
      .filter(m => m.mozo_asignado_id === mozo.id)
      .map(m => m.id);
  });

  // Persistir mesas_asignadas en SQLite
  mozosActivos.forEach(mozo => {
    database.mozos.actualizar(mozo.id, { mesas_asignadas: mozo.mesas_asignadas });
  });

  reconstruirIndices();

  console.log(`\n✅ Asignación incremental completada:`);
  mozosActivos.forEach(mozo => {
    console.log(`   ${mozo.nombre}: ${mozo.mesas_asignadas.length} mesa(s) - ${mozo.mesas_asignadas.map(id => {
      const m = indices.mesasPorId.get(id);
      return m ? m.numero : '?';
    }).join(', ') || 'ninguna'}`);
  });
  console.log(`   Mesas reasignadas: ${mesasReasignadas}\n`);

  // Notificar a todos los mozos de la zona
  mozosActivos.forEach(mozo => {
    notificarMozo(mozo.id, 'mesas_actualizadas', {
      mesas_asignadas: mozo.mesas_asignadas
    });
  });

  // Notificar a los admins
  notificarAdmins('mesas_actualizadas', {
    zona_id: zona.id,
    mozos_actualizados: mozosActivos.map(m => ({
      id: m.id,
      nombre: m.nombre,
      mesas_asignadas: m.mesas_asignadas
    }))
  });
}

function reasignarMesaPorSesionNueva(mesa_id) {
  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa || !mesa.zona_id) return;

  const zona = indices.zonasPorId.get(mesa.zona_id);
  if (!zona || zona.modo !== 'asignacion_automatica') return;

  const mozosActivos = Array.from(indices.mozosPorId.values()).filter(m => 
    m.activo && m.zona_id === zona.id
  );

  if (mozosActivos.length === 0) return;

  const mesasDeZona = Array.from(indices.mesasPorId.values()).filter(m => 
    m.zona_id === zona.id && m.activa
  );

  // Calcular cuántas mesas tiene cada mozo
  const mesasPorMozo = mozosActivos.map(mozo => {
    const cantidad = mesasDeZona.filter(m => m.mozo_asignado_id === mozo.id).length;
    return { mozo, cantidad };
  });

  // Ordenar de menor a mayor cantidad de mesas
  mesasPorMozo.sort((a, b) => a.cantidad - b.cantidad);

  const mozoConMenos = mesasPorMozo[0];
  const mozoConMas = mesasPorMozo[mesasPorMozo.length - 1];

  // Solo reasignar si hay diferencia de 2 o más mesas
  const diferencia = mozoConMas.cantidad - mozoConMenos.cantidad;

  if (diferencia >= 2) {
    const mozoActual = indices.mozosPorId.get(mesa.mozo_asignado_id);

    console.log(`\n⚖️ REBALANCEO EN ZONA ${zona.nombre}:`);
    console.log(`   Mesa ${mesa.numero} tiene nueva sesión`);
    console.log(`   Mozo actual: ${mozoActual ? mozoActual.nombre : 'ninguno'} (${mozoActual ? mesasDeZona.filter(m => m.mozo_asignado_id === mozoActual.id).length : 0} mesas)`);
    console.log(`   Mozo con menos: ${mozoConMenos.mozo.nombre} (${mozoConMenos.cantidad} mesas)`);
    console.log(`   Diferencia: ${diferencia} mesas`);

    // Si el mozo actual es el que tiene MÁS mesas, reasignar
    if (mozoActual && mozoActual.id === mozoConMas.mozo.id) {
      const mozoAnterior = mesa.mozo_asignado_id;
      mesa.mozo_asignado_id = mozoConMenos.mozo.id;
      // Persistir en SQLite
      database.mesas.actualizar(mesa.id, { mozo_asignado_id: mozoConMenos.mozo.id });
      reconstruirIndices();

      // Actualizar mesas_asignadas
      mozosActivos.forEach(mozo => {
        mozo.mesas_asignadas = mesasDeZona
          .filter(m => m.mozo_asignado_id === mozo.id)
          .map(m => m.id);
      });

      console.log(`   ✅ Mesa ${mesa.numero} reasignada: ${mozoActual.nombre} → ${mozoConMenos.mozo.nombre}`);

      // Reasignar alertas activas de esta mesa
      const alertasActivas = state.alertas.filter(a => 
        a.mesa_id === mesa.id && 
        (a.estado === 'en_atencion' || a.estado === 'aceptada' || a.estado === 'pendiente')
      );

      alertasActivas.forEach(alerta => {
        if (alerta.mozo_asignado === mozoAnterior) {
          const mozoAnt = indices.mozosPorId.get(mozoAnterior);
          if (mozoAnt && mozoAnt.alertas_activas > 0) {
            mozoAnt.alertas_activas -= 1;
            // Persistir en SQLite
            database.mozos.actualizar(mozoAnt.id, { alertas_activas: mozoAnt.alertas_activas });
          }

          alerta.mozo_asignado = mozoConMenos.mozo.id;
          alerta.aceptada_en = null;

          if (mozoConMenos.mozo.alertas_activas === 0) {
            alerta.estado = 'en_atencion';
            mozoConMenos.mozo.alertas_activas += 1;
            // Persistir en SQLite
            database.mozos.actualizar(mozoConMenos.mozo.id, { alertas_activas: mozoConMenos.mozo.alertas_activas });
          } else {
            alerta.estado = 'pendiente';
          }

          // Notificar mozos
          notificarMozo(mozoAnterior, 'alerta_reasignada', { alerta_id: alerta.id });
          notificarMozo(mozoConMenos.mozo.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

          // Notificar cliente
          notificarCliente(alerta.mesa_id, 'alerta_actualizada', enrichAlertaConMozo(alerta));
        }
      });

      // Notificar mozos y admins
      notificarMozo(mozoAnterior, 'mesas_actualizadas', {
        mesas_asignadas: mozosActivos.find(m => m.id === mozoAnterior)?.mesas_asignadas || []
      });
      notificarMozo(mozoConMenos.mozo.id, 'mesas_actualizadas', {
        mesas_asignadas: mozoConMenos.mozo.mesas_asignadas
      });
      notificarAdmins('mesas_actualizadas', {
        zona_id: zona.id
      });

      console.log(`\n   Estado después del rebalanceo:`);
      mozosActivos.forEach(mozo => {
        console.log(`   ${mozo.nombre}: ${mozo.mesas_asignadas.length} mesa(s)`);
      });
      console.log('');

      return true; // Reasignación realizada
    }
  }

  console.log(`\n⚖️ No se requiere rebalanceo en zona ${zona.nombre} (diferencia: ${diferencia})`);
  return false; // No se reasignó
}

function redistribuirMesasDeMozo(mozo_id) {
  const mozo = indices.mozosPorId.get(mozo_id);
  if (!mozo) return;

  const mesasDelMozo = [...(mozo.mesas_asignadas || [])];
  mesasDelMozo.forEach(mesa_id => {
    const mesa = indices.mesasPorId.get(mesa_id);
    if (mesa) {
      mesa.mozo_asignado_id = null;
      // Persistir en SQLite
      database.mesas.actualizar(mesa.id, { mozo_asignado_id: null });
    }
  });
  mozo.mesas_asignadas = [];
  // Persistir en SQLite
  database.mozos.actualizar(mozo_id, { mesas_asignadas: [] });
  reconstruirIndices();

  if (!mozo.zona_id) return;

  const zona = indices.zonasPorId.get(mozo.zona_id);
  if (!zona || zona.modo !== 'asignacion_automatica') return;

  asignarMesasAutomaticamente(mozo.zona_id);
}

function crearAlertaLimpieza(mesa_id, sesion_id_cerrada) {
  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) return;

  const alerta = {
    id: uuidv4(),
    mesa_id,
    sesion_id: sesion_id_cerrada,
    tipo: 'limpieza',
    prioridad: 'normal',
    estado: 'pendiente',
    creada_en: new Date(),
    aceptada_en: null,
    resuelta_en: null,
    mozo_asignado: null,
    automatica: true
  };

  state.alertas.push(alerta);

  const zona = indices.zonasPorId.get(mesa.zona_id);

  if (zona && zona.modo === 'asignacion_automatica' && mesa.mozo_asignado_id) {
    const mozoAsignado = indices.mozosPorId.get(mesa.mozo_asignado_id);

    if (mozoAsignado && mozoAsignado.activo) {
      alerta.mozo_asignado = mozoAsignado.id;

      if (mozoAsignado.alertas_activas === 0) {
        alerta.estado = 'en_atencion';
        mozoAsignado.alertas_activas += 1;
        // Persistir en SQLite
        database.mozos.actualizar(mozoAsignado.id, { alertas_activas: mozoAsignado.alertas_activas });
      }

      // Notificar mozo
      notificarMozo(mozoAsignado.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

      console.log(`🧹 Alerta de limpieza creada para Mesa ${mesa.numero} → ${mozoAsignado.nombre}`);
      return;
    }
  }

  const mozoDisponible = encontrarMozoDisponible(mesa.id, mesa.zona_id);

  if (mozoDisponible) {
    alerta.mozo_asignado = mozoDisponible.id;

    if (mozoDisponible.alertas_activas === 0) {
      alerta.estado = 'en_atencion';
      mozoDisponible.alertas_activas += 1;
      // Persistir en SQLite
      database.mozos.actualizar(mozoDisponible.id, { alertas_activas: mozoDisponible.alertas_activas });
    }

    // Notificar mozo
    notificarMozo(mozoDisponible.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

    console.log(`🧹 Alerta de limpieza creada para Mesa ${mesa.numero} → ${mozoDisponible.nombre}`);
  } else {
    console.log(`⚠️ Alerta de limpieza creada para Mesa ${mesa.numero} pero no hay mozos disponibles`);
  }
}

// =====================================================
// ENDPOINTS DE ZONAS
// =====================================================

app.post('/api/zonas', (req, res) => {
  const { nombre, descripcion, modo, max_alertas_cola } = req.body;

  if (!nombre) {
    return res.status(400).json({ error: 'El nombre es obligatorio' });
  }

  try {
    const zona = database.zonas.crear(
      nombre, 
      descripcion || '', 
      modo || 'libre', 
      max_alertas_cola || 5
    );

    // Notificar admins
    notificarAdmins('zona_creada', zona);

    res.status(201).json(zona);
  } catch (error) {
    console.error('Error al crear zona:', error);

    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ error: 'Ya existe una zona con ese nombre' });
    }

    res.status(500).json({ error: 'Error al crear zona' });
  }
});

app.get('/api/zonas', (req, res) => {
  try {
    const zonas = database.zonas.obtenerTodas();
    res.json(zonas);
  } catch (error) {
    console.error('Error al obtener zonas:', error);
    res.status(500).json({ error: 'Error al obtener zonas' });
  }
});

app.get('/api/zonas/:id', (req, res) => {
  try {
    const zonaId = parseInt(req.params.id);
    const zona = database.zonas.obtenerPorId(zonaId);

    if (!zona) {
      return res.status(404).json({ error: 'Zona no encontrada' });
    }

    // Mesas y mozos aún están en memoria
    const mesasEnZona = state.mesas.filter(m => m.zona_id === zonaId);
    const mozosEnZona = state.mozos.filter(m => m.zona_id === zonaId);

    res.json({
      ...zona,
      total_mesas: mesasEnZona.length,
      total_mozos: mozosEnZona.length,
      mesas: mesasEnZona,
      mozos: mozosEnZona
    });
  } catch (error) {
    console.error('Error al obtener zona:', error);
    res.status(500).json({ error: 'Error al obtener zona' });
  }
});

app.put('/api/zonas/:id', (req, res) => {
  try {
    const zonaId = parseInt(req.params.id);
    const zona = database.zonas.obtenerPorId(zonaId);

    if (!zona) {
      return res.status(404).json({ error: 'Zona no encontrada' });
    }

    const { nombre, descripcion, modo, max_alertas_cola } = req.body;

    if (!nombre) {
      return res.status(400).json({ error: 'El nombre es obligatorio' });
    }

    // Actualizar todos los campos
    const stmt = database.db.prepare(`
      UPDATE zonas 
      SET nombre = ?, 
          descripcion = ?, 
          modo = ?, 
          max_alertas_cola = ?
      WHERE id = ?
    `);

    stmt.run(
      nombre,
      descripcion || zona.descripcion || '',
      modo || zona.modo || 'libre',
      max_alertas_cola !== undefined ? max_alertas_cola : (zona.max_alertas_cola || 5),
      zonaId
    );

    // Obtener zona actualizada
    const zonaActualizada = database.zonas.obtenerPorId(zonaId);

    // Reconstruir índices para que se actualice en memoria
    reconstruirIndices();

    // Si cambió el modo, ajustar asignaciones
    if (modo && modo !== zona.modo) {
      if (modo === 'asignacion_automatica') {
        asignarMesasAutomaticamente(zonaId);
      } else if (modo === 'libre') {
        // Liberar mesas de la zona
        const mesasDeZona = Array.from(indices.mesasPorId.values()).filter(m => m.zona_id === zonaId);
        mesasDeZona.forEach(mesa => {
          mesa.mozo_asignado_id = null;
          // Persistir en SQLite
          database.mesas.actualizar(mesa.id, { mozo_asignado_id: null });
        });

        // Limpiar asignaciones de mozos de la zona
        const mozosDeZona = Array.from(indices.mozosPorId.values()).filter(m => m.zona_id === zonaId);
        mozosDeZona.forEach(mozo => {
          mozo.mesas_asignadas = [];
          // Persistir en SQLite
          database.mozos.actualizar(mozo.id, { mesas_asignadas: [] });
        });
      }
    }

    // Notificar admins
    notificarAdmins('zona_actualizada', zonaActualizada);

    res.json(zonaActualizada);
  } catch (error) {
    console.error('Error al actualizar zona:', error);
    res.status(500).json({ error: 'Error al actualizar zona' });
  }
});

app.delete('/api/zonas/:id', (req, res) => {
  try {
    const zonaId = parseInt(req.params.id);

    // Verificar que la zona existe
    const zona = database.zonas.obtenerPorId(zonaId);
    if (!zona) {
      return res.status(404).json({ error: 'Zona no encontrada' });
    }

    // Verificar que no tenga mesas (aún en memoria)
    const mesasEnZona = state.mesas.filter(m => m.zona_id === zonaId);
    if (mesasEnZona.length > 0) {
      return res.status(400).json({ 
        error: 'No se puede eliminar la zona porque tiene mesas asignadas',
        mesas_asignadas: mesasEnZona.length
      });
    }

    // Verificar que no tenga mozos (aún en memoria)
    const mozosEnZona = state.mozos.filter(m => m.zona_id === zonaId);
    if (mozosEnZona.length > 0) {
      return res.status(400).json({ 
        error: 'No se puede eliminar la zona porque tiene mozos asignados',
        mozos_asignados: mozosEnZona.length
      });
    }

    // Eliminar zona de SQLite
    database.zonas.eliminar(zonaId);

    // Reconstruir índices
    reconstruirIndices();

    // Notificar admins
    notificarAdmins('zona_eliminada', { id: zonaId });

    res.json({ mensaje: 'Zona eliminada correctamente' });
  } catch (error) {
    console.error('Error al eliminar zona:', error);
    res.status(500).json({ error: 'Error al eliminar zona' });
  }
});

// =====================================================
// ENDPOINTS DE MESAS
// =====================================================

app.get("/api/mesa/:codigo", (req, res) => {
  const mesa = Array.from(indices.mesasPorId.values()).find(
    m => m.codigo === req.params.codigo.toUpperCase() && m.activa === true
  );

  if (!mesa) return res.status(404).json({ error: "Mesa no encontrada" });

  // ✅ MIGRADO A SQLite
  const sesion = database.sesiones.obtenerActivaPorMesa(mesa.id);

  // ✅ NUEVO: Ocultar sesiones creadas por Anfitrión para los clientes
  let sesionParaCliente = null;

  if (sesion && sesion.creada_por !== 'anfitrion') {
    // Solo mostrar sesiones de clientes reales
    sesionParaCliente = {
      id: sesion.sesion_id,
      sesion_id: sesion.sesion_id,
      mesa_id: sesion.mesa_id,
      nombre_comensal_principal: sesion.nombre_comensal_principal,
      comensales_incorporados: sesion.comensales_incorporados || [],
      estado: sesion.estado,
      creada_en: sesion.created_at || sesion.creada_en,
      cerrada_en: sesion.closed_at || sesion.cerrada_en,
      creada_por: sesion.creada_por || null
    };
  }
  // Si es sesión de Anfitrión, devolver null (como si no hubiera sesión)

  res.json({
    mesa_id: mesa.id,
    numero: mesa.numero,
    codigo: mesa.codigo,
    zona: mesa.zona,
    zona_id: mesa.zona_id,
    timestamp: new Date(),
    sesion_activa: sesionParaCliente
  });
});

app.post('/api/mesas', (req, res) => {
  const { numero, capacidad, zona_id } = req.body;

  if (!numero) {
    return res.status(400).json({ error: 'El número de mesa es obligatorio' });
  }

  try {
    // Verificar que la zona existe
    if (zona_id) {
      const zona = database.zonas.obtenerPorId(zona_id);
      if (!zona) {
        return res.status(400).json({ error: 'La zona especificada no existe' });
      }
    }

    // Obtener cantidad actual de mesas para generar IDs
    const mesasActuales = database.mesas.obtenerTodas();
    const mesa_id = `mesa-${mesasActuales.length + 1}`;
    const codigo = `M${String(mesasActuales.length + 1).padStart(3, '0')}`;

    const nuevaMesa = database.mesas.crear(
      mesa_id,
      codigo,
      numero,
      zona_id || null,
      capacidad || 4
    );

    // Agregar zona_nombre para compatibilidad
    if (zona_id) {
      const zona = database.zonas.obtenerPorId(zona_id);
      nuevaMesa.zona = zona ? zona.nombre : '';
    }

    // Reconstruir índices
    reconstruirIndices();

    console.log(`\n➕ Mesa ${nuevaMesa.numero} creada`);
    console.log(`   Zona: ${nuevaMesa.zona_id}`);
    console.log(`   Activa: ${nuevaMesa.activa}`);

    // Si la mesa está en una zona con asignación automática, asignar mozo
    if (nuevaMesa.zona_id) {
      const zona = database.zonas.obtenerPorId(nuevaMesa.zona_id);
      console.log(`   Modo zona: ${zona ? zona.modo : 'zona no encontrada'}`);

      if (zona && zona.modo === 'asignacion_automatica') {
        asignarMesasAutomaticamente(nuevaMesa.zona_id);
      }
    }

    // Notificar admins y módulos
    notificarAdmins('mesa_creada', nuevaMesa);
    notificarTodos('mesas_actualizadas', {});

    res.status(201).json(nuevaMesa);
  } catch (error) {
    console.error('Error al crear mesa:', error);
    res.status(500).json({ error: 'Error al crear mesa' });
  }
});

app.put('/api/mesas/:id', (req, res) => {
  try {
    const mesa_id = req.params.id;
    const mesaActual = database.mesas.obtenerPorId(mesa_id);

    if (!mesaActual) {
      return res.status(404).json({ error: 'Mesa no encontrada' });
    }

    const { numero, zona_id, capacidad } = req.body;

    // Verificar que la zona existe si se está cambiando
    if (zona_id !== undefined && zona_id !== mesaActual.zona_id) {
      if (zona_id !== null) {
        const zona = database.zonas.obtenerPorId(zona_id);
        if (!zona) {
          return res.status(400).json({ error: 'La zona especificada no existe' });
        }
      }
    }

    // Actualizar mesa en SQLite
    const datosActualizar = {};
    if (numero !== undefined) datosActualizar.numero = numero;
    if (capacidad !== undefined) datosActualizar.capacidad = capacidad;
    if (zona_id !== undefined) datosActualizar.zona_id = zona_id;

    database.mesas.actualizar(mesa_id, datosActualizar);

    // Obtener mesa actualizada
    const mesaActualizada = database.mesas.obtenerPorId(mesa_id);

    // Formatear para respuesta
    const mesaFormateada = {
      id: mesaActualizada.mesa_id,
      codigo: mesaActualizada.codigo,
      numero: mesaActualizada.numero,
      capacidad: mesaActualizada.capacidad,
      zona: mesaActualizada.zona_nombre || '',
      zona_id: mesaActualizada.zona_id,
      estado: mesaActualizada.estado,
      activa: mesaActualizada.activa === 1,
      mozo_asignado_id: mesaActualizada.mozo_asignado_id
    };

    // Reconstruir índices
    reconstruirIndices();

    // Notificar cambios
    notificarAdmins('mesa_actualizada', mesaFormateada);
    notificarTodos('mesas_actualizadas', {});

    res.json(mesaFormateada);
  } catch (error) {
    console.error('Error al actualizar mesa:', error);
    res.status(500).json({ error: 'Error al actualizar mesa' });
  }
});

app.put('/api/mesas/:id/activar', (req, res) => {
  try {
    const mesa_id = req.params.id;
    const mesaActual = database.mesas.obtenerPorId(mesa_id);

    if (!mesaActual) {
      return res.status(404).json({ error: 'Mesa no encontrada' });
    }

    // Actualizar estado en SQLite
    database.db.prepare('UPDATE mesas SET activa = 1 WHERE mesa_id = ?').run(mesa_id);

    // Obtener mesa actualizada
    const mesaActualizada = database.mesas.obtenerPorId(mesa_id);

    // Reconstruir índices
    reconstruirIndices();

    console.log(`\n🔓 Mesa ${mesaActualizada.numero} activada`);
    console.log(`   Zona: ${mesaActualizada.zona_id}`);
    console.log(`   Activa: ${mesaActualizada.activa === 1}`);

    // Si la mesa está en una zona con asignación automática, reasignar
    if (mesaActualizada.zona_id) {
      const zona = database.zonas.obtenerPorId(mesaActualizada.zona_id);
      console.log(`   Modo zona: ${zona ? zona.modo : 'zona no encontrada'}`);

      if (zona && zona.modo === 'asignacion_automatica') {
        asignarMesasAutomaticamente(mesaActualizada.zona_id);
      }
    }

    // Formatear respuesta
    const mesaFormateada = {
      id: mesaActualizada.mesa_id,
      codigo: mesaActualizada.codigo,
      numero: mesaActualizada.numero,
      capacidad: mesaActualizada.capacidad,
      zona: mesaActualizada.zona_nombre || '',
      zona_id: mesaActualizada.zona_id,
      estado: mesaActualizada.estado,
      activa: mesaActualizada.activa === 1,
      mozo_asignado_id: mesaActualizada.mozo_asignado_id
    };

    notificarTodos('mesas_actualizadas', {});

    res.json(mesaFormateada);
  } catch (error) {
    console.error('Error al activar mesa:', error);
    res.status(500).json({ error: 'Error al activar mesa' });
  }
});

app.put('/api/mesas/:id/desactivar', (req, res) => {
  try {
    const mesa_id = req.params.id;
    const mesaActual = database.mesas.obtenerPorId(mesa_id);

    if (!mesaActual) {
      return res.status(404).json({ error: 'Mesa no encontrada' });
    }

    // ✅ MIGRADO A SQLite: Verificar si hay sesión activa
    const sesionActiva = database.sesiones.obtenerActivaPorMesa(mesa_id);
    if (sesionActiva) {
      return res.status(400).json({ 
        error: 'No se puede desactivar la mesa porque tiene una sesión activa',
        sesion_id: sesionActiva.sesion_id
      });
    }

    const zona_id_guardada = mesaActual.zona_id;

    // Actualizar estado en SQLite
    database.db.prepare('UPDATE mesas SET activa = 0 WHERE mesa_id = ?').run(mesa_id);

    // Reconstruir índices
    reconstruirIndices();

    // Formatear respuesta
    const mesaActualizada = database.mesas.obtenerPorId(mesa_id);
    const mesaFormateada = {
      id: mesaActualizada.mesa_id,
      codigo: mesaActualizada.codigo,
      numero: mesaActualizada.numero,
      capacidad: mesaActualizada.capacidad,
      zona: mesaActualizada.zona_nombre || '',
      zona_id: mesaActualizada.zona_id,
      estado: mesaActualizada.estado,
      activa: mesaActualizada.activa === 1,
      mozo_asignado_id: mesaActualizada.mozo_asignado_id
    };

    notificarTodos('mesas_actualizadas', {});

    // Si la mesa estaba en una zona con asignación automática, reasignar
    if (zona_id_guardada) {
      const zona = database.zonas.obtenerPorId(zona_id_guardada);
      if (zona && zona.modo === 'asignacion_automatica') {
        asignarMesasAutomaticamente(zona_id_guardada);
      }
    }

    res.json(mesaFormateada);
  } catch (error) {
    console.error('Error al desactivar mesa:', error);
    res.status(500).json({ error: 'Error al desactivar mesa' });
  }
});

app.delete('/api/mesas/:id', (req, res) => {
  try {
    const mesa_id = req.params.id;
    const mesaActual = database.mesas.obtenerPorId(mesa_id);

    if (!mesaActual) {
      return res.status(404).json({ error: 'Mesa no encontrada' });
    }

    // ✅ MIGRADO A SQLite: Verificar si hay sesión activa
    const sesionActiva = database.sesiones.obtenerActivaPorMesa(mesa_id);
    if (sesionActiva) {
      return res.status(400).json({ 
        error: 'No se puede eliminar la mesa porque tiene una sesión activa',
        sesion_id: sesionActiva.sesion_id
      });
    }

    // Eliminar de SQLite
    database.mesas.eliminar(mesa_id);

    // Reconstruir índices
    reconstruirIndices();

    notificarTodos('mesas_actualizadas', {});

    res.json({ mensaje: 'Mesa eliminada' });
  } catch (error) {
    console.error('Error al eliminar mesa:', error);
    res.status(500).json({ error: 'Error al eliminar mesa' });
  }
});

app.get('/api/mesas', (req, res) => {
  try {
    const mesas = database.mesas.obtenerTodas();

    // Convertir formato SQLite a formato esperado por el frontend
    const mesasFormateadas = mesas.map(m => ({
      id: m.mesa_id,
      codigo: m.codigo,
      numero: m.numero,
      capacidad: m.capacidad,
      zona: m.zona_nombre || '',
      zona_id: m.zona_id,
      estado: m.estado,
      activa: m.activa === 1,
      mozo_asignado_id: m.mozo_asignado_id
    }));

    res.json(mesasFormateadas);
  } catch (error) {
    console.error('Error al obtener mesas:', error);
    res.status(500).json({ error: 'Error al obtener mesas' });
  }
});

// =====================================================
// ENDPOINTS DE MOZOS
// =====================================================

app.post('/api/mozos', (req, res) => {
  const { nombre, zona_id } = req.body;

  if (!nombre) {
    return res.status(400).json({ error: 'El nombre es obligatorio' });
  }

  try {
    // Verificar que la zona existe
    if (zona_id) {
      const zona = database.zonas.obtenerPorId(zona_id);
      if (!zona) {
        return res.status(400).json({ error: 'La zona especificada no existe' });
      }
    }

    // Obtener cantidad actual de mozos para generar ID
    const mozosActuales = database.mozos.obtenerTodos();
    const mozo_id = `mozo-${mozosActuales.length + 1}`;

    const nuevoMozo = database.mozos.crear(
      mozo_id,
      nombre,
      zona_id || null
    );

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('mozo_creado', nuevoMozo);
    io.emit('mozos_actualizados', { mozo_id: nuevoMozo.mozo_id, accion: 'crear' });

    res.status(201).json(nuevoMozo);
  } catch (error) {
    console.error('Error al crear mozo:', error);
    res.status(500).json({ error: 'Error al crear mozo' });
  }
});

app.put('/api/mozos/:id', (req, res) => {
  try {
    const mozo_id = req.params.id;
    const mozoActual = database.mozos.obtenerPorId(mozo_id);

    if (!mozoActual) {
      return res.status(404).json({ error: 'Mozo no encontrado' });
    }

    const { nombre, zona_id } = req.body;

    // Verificar que la zona existe
    if (zona_id !== undefined && zona_id !== mozoActual.zona_id) {
      if (zona_id !== null) {
        const zona = database.zonas.obtenerPorId(zona_id);
        if (!zona) {
          return res.status(400).json({ error: 'La zona especificada no existe' });
        }
      }
    }

    // Actualizar mozo en SQLite
    const datosActualizar = {};
    if (nombre !== undefined) datosActualizar.nombre = nombre;
    if (zona_id !== undefined) datosActualizar.zona_id = zona_id;

    database.mozos.actualizar(mozo_id, datosActualizar);

    // Obtener mozo actualizado
    const mozoActualizado = database.mozos.obtenerPorId(mozo_id);

    // Formatear respuesta
    const mozoFormateado = {
      id: mozoActualizado.mozo_id,
      nombre: mozoActualizado.nombre,
      estado: mozoActualizado.estado,
      activo: mozoActualizado.activo === 1,
      zona_id: mozoActualizado.zona_id,
      mesa_actual: null,
      alertas_activas: mozoActualizado.alertas_activas || 0,
      cola: [],
      mesas_asignadas: JSON.parse(mozoActualizado.mesas_asignadas || '[]'),
      reasignaciones_realizadas: mozoActualizado.reasignaciones_realizadas || 0
    };

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('mozo_actualizado', mozoFormateado);
    io.emit('mozos_actualizados', { mozo_id: mozo_id, accion: 'editar' });

    res.json(mozoFormateado);
  } catch (error) {
    console.error('Error al actualizar mozo:', error);
    res.status(500).json({ error: 'Error al actualizar mozo' });
  }
});

app.put('/api/mozos/:id/activar', (req, res) => {
  try {
    const mozo_id = req.params.id;
    const mozoActual = database.mozos.obtenerPorId(mozo_id);

    if (!mozoActual) {
      return res.status(404).json({ error: 'Mozo no encontrado' });
    }

    // Actualizar en SQLite
    database.mozos.actualizar(mozo_id, { activo: true });

    // Obtener mozo actualizado
    const mozoActualizado = database.mozos.obtenerPorId(mozo_id);

    // Si está en zona con asignación automática, limpiar mesas asignadas
    if (mozoActualizado.zona_id) {
      const zona = database.zonas.obtenerPorId(mozoActualizado.zona_id);
      if (zona && zona.modo === 'asignacion_automatica') {
        database.mozos.actualizar(mozo_id, { mesas_asignadas: [] });
        console.log(`✅ Mozo ${mozoActualizado.nombre} activado en zona ${zona.nombre} con 0 mesas asignadas`);
      }
    }

    // Formatear respuesta
    const mozoFormateado = {
      id: mozo_id,
      nombre: mozoActualizado.nombre,
      estado: mozoActualizado.estado,
      activo: true,
      zona_id: mozoActualizado.zona_id,
      mesa_actual: null,
      alertas_activas: mozoActualizado.alertas_activas || 0,
      cola: [],
      mesas_asignadas: [],
      reasignaciones_realizadas: mozoActualizado.reasignaciones_realizadas || 0
    };

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('mozo_actualizado', mozoFormateado);
    io.emit('mozos_actualizados', { mozo_id: mozo_id, accion: 'activar' });

    res.json(mozoFormateado);
  } catch (error) {
    console.error('Error al activar mozo:', error);
    res.status(500).json({ error: 'Error al activar mozo' });
  }
});

app.put('/api/mozos/:id/desactivar', (req, res) => {
  try {
    const mozo_id = req.params.id;
    const mozoActual = database.mozos.obtenerPorId(mozo_id);

    if (!mozoActual) {
      return res.status(404).json({ error: 'Mozo no encontrado' });
    }

    const zona_id_guardada = mozoActual.zona_id;

    // Logging para debug
    const alertasAntesDeDesactivar = state.alertas.filter(a => 
      a.mozo_asignado === mozo_id && 
      (a.estado === 'en_atencion' || a.estado === 'aceptada' || a.estado === 'pendiente')
    ).length;

    const zona = zona_id_guardada ? database.zonas.obtenerPorId(zona_id_guardada) : null;

    console.log(`\n🔴 DESACTIVANDO MOZO: ${mozoActual.nombre}`);
    console.log(`   Alertas a redistribuir: ${alertasAntesDeDesactivar}`);
    console.log(`   Zona: ${zona ? zona.nombre : 'Sin zona'}`);

    // Actualizar en SQLite
    database.mozos.actualizar(mozo_id, { 
      activo: false,
      alertas_activas: 0,
      mesas_asignadas: []
    });

    // Obtener del índice para redistribuir
    const mozoIndice = indices.mozosPorId.get(mozo_id);
    if (mozoIndice) {
      mozoIndice.activo = false;
      mozoIndice.alertas_activas = 0;
      mozoIndice.mesas_asignadas = [];
    }

    redistribuirAlertasDeMozo(mozo_id);
    redistribuirMesasDeMozo(mozo_id);

    console.log(`✅ Mozo ${mozoActual.nombre} desactivado completamente\n`);

    // Formatear respuesta
    const mozoFormateado = {
      id: mozo_id,
      nombre: mozoActual.nombre,
      estado: mozoActual.estado,
      activo: false,
      zona_id: mozoActual.zona_id,
      mesa_actual: null,
      alertas_activas: 0,
      cola: [],
      mesas_asignadas: [],
      reasignaciones_realizadas: mozoActual.reasignaciones_realizadas || 0
    };

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('mozo_actualizado', mozoFormateado);
    io.emit('mozos_actualizados', { mozo_id: mozo_id, accion: 'desactivar' });

    // Si estaba en zona con asignación automática, reasignar mesas
    if (zona_id_guardada) {
      const zona = database.zonas.obtenerPorId(zona_id_guardada);
      if (zona && zona.modo === 'asignacion_automatica') {
        asignarMesasAutomaticamente(zona_id_guardada);
      }
    }

    res.json({ 
      mozo: mozoFormateado,
      mensaje: 'Mozo desactivado y recursos redistribuidos'
    });
  } catch (error) {
    console.error('Error al desactivar mozo:', error);
    res.status(500).json({ error: 'Error al desactivar mozo' });
  }
});

app.delete('/api/mozos/:id', (req, res) => {
  try {
    const mozo_id = req.params.id;
    const mozoActual = database.mozos.obtenerPorId(mozo_id);

    if (!mozoActual) {
      return res.status(404).json({ error: 'Mozo no encontrado' });
    }

    // Verificar si tiene alertas activas
    const alertasActivas = state.alertas.filter(a => 
      a.mozo_asignado === mozo_id && 
      (a.estado === 'pendiente' || a.estado === 'en_atencion' || a.estado === 'aceptada')
    );

    if (alertasActivas.length > 0) {
      return res.status(400).json({ 
        error: 'No se puede eliminar el mozo porque tiene alertas activas',
        alertas_activas: alertasActivas.length
      });
    }

    // Eliminar de SQLite
    database.mozos.eliminar(mozo_id);

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('mozo_eliminado', { id: mozo_id });
    io.emit('mozos_actualizados', { mozo_id: mozo_id, accion: 'eliminar' });

    res.json({ mensaje: 'Mozo eliminado' });
  } catch (error) {
    console.error('Error al eliminar mozo:', error);
    res.status(500).json({ error: 'Error al eliminar mozo' });
  }
});

app.get("/api/mozos", (req, res) => {
  try {
    const mozos = database.mozos.obtenerTodos();

    // Convertir formato SQLite a formato esperado
    const mozosFormateados = mozos.map(m => ({
      id: m.mozo_id,
      nombre: m.nombre,
      estado: m.estado,
      activo: m.activo === 1,
      zona_id: m.zona_id,
      mesa_actual: null,
      alertas_activas: m.alertas_activas || 0,
      cola: [],
      mesas_asignadas: JSON.parse(m.mesas_asignadas || '[]'),
      reasignaciones_realizadas: m.reasignaciones_realizadas || 0
    }));

    res.json(mozosFormateados);
  } catch (error) {
    console.error('Error al obtener mozos:', error);
    res.status(500).json({ error: 'Error al obtener mozos' });
  }
});

// =====================================================
// ENDPOINTS DE SESIONES
// =====================================================

app.post('/api/sesiones/crear', (req, res) => {
  const { mesa_id, nombre_comensal } = req.body;

  if (!mesa_id || !nombre_comensal) {
    return res.status(400).json({ error: 'Faltan datos' });
  }

  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) return res.status(404).json({ error: 'Mesa no encontrada' });

  // ✅ MIGRADO A SQLite
  const sesionAnterior = database.sesiones.obtenerActivaPorMesa(mesa_id);
  if (sesionAnterior) {
    // Cerrar sesión anterior en SQLite
    database.sesiones.cerrar(sesionAnterior.sesion_id);

    const alertasAntiguas = state.alertas.filter(a => a.sesion_id === sesionAnterior.sesion_id && a.estado !== 'atendida');

    alertasAntiguas.forEach(a => {
      const estabaActiva = (a.estado === 'en_atencion' || a.estado === 'aceptada');
      a.estado = 'cancelada';

      if (estabaActiva && a.mozo_asignado) {
        const mozo = indices.mozosPorId.get(a.mozo_asignado);
        if (mozo) {
          mozo.alertas_activas = Math.max(0, mozo.alertas_activas - 1);
          // Persistir en SQLite
          database.mozos.actualizar(mozo.id, { alertas_activas: mozo.alertas_activas });
        }
      }

      // Notificar mozo de cancelación
      if (a.mozo_asignado) {
        notificarMozo(a.mozo_asignado, 'alerta_cancelada', { alerta_id: a.id });
      }
    });

    // ✅ NUEVO: Solo crear alerta de limpieza si NO fue creada por anfitrión
    if (sesionAnterior.creada_por !== 'anfitrion') {
      crearAlertaLimpieza(mesa_id, sesionAnterior.sesion_id);
    } else {
      console.log(`🎩 Sesión de Anfitrión reemplazada por cliente, sin alerta de limpieza`);
    }
  }

  // ✅ MIGRADO A SQLite: Crear nueva sesión
  const sesion_id = uuidv4();
  const sesion = database.sesiones.crear(sesion_id, mesa_id, nombre_comensal);

  // ✅ DEBUG: Ver qué fecha se guardó
  console.log('🕐 Sesión creada:', {
    sesion_id: sesion.sesion_id,
    created_at: sesion.created_at,
    fecha_servidor: new Date().toISOString()
  });

  // Agregar campos adicionales para compatibilidad con el frontend
  const sesionFormateada = {
    id: sesion.sesion_id, // Alias para compatibilidad
    sesion_id: sesion.sesion_id,
    mesa_id: sesion.mesa_id,
    nombre_comensal_principal: sesion.nombre_comensal_principal,
    comensales_incorporados: sesion.comensales_incorporados || [],
    estado: "activa",
    creada_en: sesion.created_at || new Date(),
    cerrada_en: null,
    creada_por: sesion.creada_por || null
  };

  // Actualizar estado de mesa
  mesa.estado = "ocupada";
  database.mesas.actualizar(mesa_id, { estado: "ocupada" });
  reconstruirIndices();

  // ✅ Intentar rebalancear mesas si hay desequilibrio
  reasignarMesaPorSesionNueva(mesa_id);

  // Notificar admins y módulos
  notificarAdmins('sesion_creada', sesionFormateada);
  notificarTodos('mesas_actualizadas', {});

  // ✅ NUEVO: Notificar a TODOS los clientes que se creó una sesión (para sincronización)
  notificarTodos('sesion_creada', sesionFormateada);

  res.status(201).json(sesionFormateada);
});

app.post('/api/sesiones/:id/incorporar', (req, res) => {
  const { nombre_comensal } = req.body;

  // ✅ MIGRADO A SQLite
  const sesion = database.sesiones.obtenerPorId(req.params.id);
  if (!sesion || sesion.estado !== 'activa') {
    return res.status(404).json({ error: 'Sesión no encontrada' });
  }

  const nombreFinal = nombre_comensal && nombre_comensal.trim() 
    ? nombre_comensal.trim() 
    : `Comensal ${sesion.comensales_incorporados.length + 2}`;

  // Agregar comensal con ID
  const nuevoComensal = {
    id: uuidv4(),
    nombre: nombreFinal
  };

  sesion.comensales_incorporados.push(nuevoComensal);

  // Actualizar en SQLite
    database.sesiones.actualizarComensales(sesion.sesion_id, sesion.comensales_incorporados);

    // Formatear respuesta con compatibilidad
    const sesionFormateada = {
      id: sesion.sesion_id,
      sesion_id: sesion.sesion_id,
      mesa_id: sesion.mesa_id,
      nombre_comensal_principal: sesion.nombre_comensal_principal,
      comensales_incorporados: sesion.comensales_incorporados,
      estado: sesion.estado,
      creada_en: sesion.created_at || sesion.creada_en,
      cerrada_en: sesion.closed_at || sesion.cerrada_en,
      creada_por: sesion.creada_por || null
    };

    // ✅ AGREGAR ESTAS 2 LÍNEAS:
    notificarAdmins('sesion_actualizada', sesionFormateada);
    notificarTodos('comensal_incorporado', sesionFormateada);

    res.json(sesionFormateada);
  });

app.post('/api/sesiones/:id/cerrar', (req, res) => {
  const { comensal_nombre } = req.body;

  // ✅ MIGRADO A SQLite
  const sesion = database.sesiones.obtenerPorId(req.params.id);
  if (!sesion) return res.status(404).json({ error: 'Sesión no encontrada' });

  const esTitular = !comensal_nombre || comensal_nombre === sesion.nombre_comensal_principal;

  if (esTitular) {
    if (sesion.comensales_incorporados.length > 0) {
      const nuevoTitular = sesion.comensales_incorporados.shift();

      // Actualizar titular en SQLite
      database.sesiones.actualizarTitular(sesion.sesion_id, nuevoTitular.nombre);

      // Actualizar comensales en SQLite
      database.sesiones.actualizarComensales(sesion.sesion_id, sesion.comensales_incorporados);

      // Actualizar objeto local para respuesta
      sesion.nombre_comensal_principal = nuevoTitular.nombre;

      // Formatear respuesta
      const sesionFormateada = {
        id: sesion.sesion_id,
        sesion_id: sesion.sesion_id,
        mesa_id: sesion.mesa_id,
        nombre_comensal_principal: sesion.nombre_comensal_principal,
        comensales_incorporados: sesion.comensales_incorporados,
        estado: sesion.estado,
        creada_en: sesion.created_at || sesion.creada_en,
        cerrada_en: sesion.closed_at || sesion.cerrada_en,
        creada_por: sesion.creada_por || null
      };

      res.json({ 
        sesion: sesionFormateada, 
        mensaje: 'Has salido de la mesa',
        nuevo_titular: nuevoTitular.nombre,
        notificacion: `${nuevoTitular.nombre} es ahora responsable de la mesa`,
        cambio_titular: true
      });
    } else {
      // ✅ Cerrar sesión en SQLite
      database.sesiones.cerrar(sesion.sesion_id);

      // Actualizar estado de mesa
      const mesa = indices.mesasPorId.get(sesion.mesa_id);
      if (mesa) {
        mesa.estado = "disponible";
        database.mesas.actualizar(mesa.id, { estado: "disponible" });
        reconstruirIndices();
      }

      // IMPORTANTE: Usar sesion.sesion_id en lugar de sesion.id
      const alertas = state.alertas.filter(a => a.sesion_id === sesion.sesion_id && a.estado !== 'atendida');
      alertas.forEach(a => {
        a.estado = 'cancelada';
        if (a.mozo_asignado) {
          const mozo = indices.mozosPorId.get(a.mozo_asignado);
          if (mozo && (a.estado === 'en_atencion' || a.estado === 'aceptada')) {
            mozo.alertas_activas = Math.max(0, mozo.alertas_activas - 1);
            // Persistir en SQLite
            database.mozos.actualizar(mozo.id, { alertas_activas: mozo.alertas_activas });
          }
          notificarMozo(a.mozo_asignado, 'alerta_cancelada', { alerta_id: a.id });
        }
      });

      // ✅ NUEVO: Crear alerta de limpieza al cerrar sesión naturalmente
      if (sesion.creada_por !== 'anfitrion') {
        crearAlertaLimpieza(sesion.mesa_id, sesion.sesion_id);
      }

      // Notificar actualización de mesas
      notificarTodos('mesas_actualizadas', {});

      // Formatear respuesta
      const sesionFormateada = {
        id: sesion.sesion_id,
        sesion_id: sesion.sesion_id,
        mesa_id: sesion.mesa_id,
        nombre_comensal_principal: sesion.nombre_comensal_principal,
        comensales_incorporados: sesion.comensales_incorporados,
        estado: 'cerrada',
        creada_en: sesion.created_at || sesion.creada_en,
        cerrada_en: new Date(),
        creada_por: sesion.creada_por || null
      };

      res.json({ 
        sesion: sesionFormateada, 
        mensaje: 'Sesión cerrada completamente',
        cierre_completo: true
      });
    }
  } else {
    const index = sesion.comensales_incorporados.findIndex(c => c.nombre === comensal_nombre);

    if (index !== -1) {
      sesion.comensales_incorporados.splice(index, 1);

      // Actualizar comensales en SQLite
      database.sesiones.actualizarComensales(sesion.sesion_id, sesion.comensales_incorporados);

      // Formatear respuesta
      const sesionFormateada = {
        id: sesion.sesion_id,
        sesion_id: sesion.sesion_id,
        mesa_id: sesion.mesa_id,
        nombre_comensal_principal: sesion.nombre_comensal_principal,
        comensales_incorporados: sesion.comensales_incorporados,
        estado: sesion.estado,
        creada_en: sesion.created_at || sesion.creada_en,
        cerrada_en: sesion.closed_at || sesion.cerrada_en,
        creada_por: sesion.creada_por || null
      };

      res.json({ 
        sesion: sesionFormateada, 
        mensaje: 'Has salido de la mesa',
        titular_actual: sesion.nombre_comensal_principal,
        cambio_titular: false
      });
    } else {
      res.status(400).json({ error: 'Comensal no encontrado' });
    }
  }
});

app.get('/api/sesiones', (req, res) => {
  // ✅ MIGRADO A SQLite
  const sesionesActivas = database.sesiones.obtenerActivas();

  // Agregar campo 'id' para compatibilidad con frontend
  const sesionesFormateadas = sesionesActivas.map(s => ({
    ...s,
    id: s.sesion_id // Alias para compatibilidad
  }));

  res.json(sesionesFormateadas);
});

// =====================================================
// ENDPOINTS DE ALERTAS
// =====================================================

app.post('/api/alertas', (req, res) => {
  const { mesa_id, sesion_id, tipo, prioridad = 'normal' } = req.body;
  if (!mesa_id || !tipo) return res.status(400).json({ error: 'Faltan datos' });

  // ✅ Verificar alertas recientes (ahora desde SQLite)
  const alertaReciente = database.alertas.obtenerRecientePorMesa(mesa_id, 5);

  if (alertaReciente) {
    const ahora = new Date();
    const tiempoTranscurrido = Math.floor((ahora - new Date(alertaReciente.creada_en)) / 1000);
    const minutos = Math.floor(tiempoTranscurrido / 60);
    const segundos = tiempoTranscurrido % 60;
    const cincoMinutos = 5 * 60 * 1000;

    return res.status(429).json({ 
      error: 'alerta_reciente',
      mensaje: `Un compañero de tu mesa ya llamó al mozo hace ${minutos}:${String(segundos).padStart(2, '0')}`,
      tiempo_transcurrido: tiempoTranscurrido,
      tiempo_restante: Math.ceil((cincoMinutos - (ahora - new Date(alertaReciente.creada_en))) / 1000)
    });
  }

  const alerta = {
    id: uuidv4(),
    mesa_id,
    sesion_id,
    tipo,
    prioridad,
    estado: 'pendiente',
    creada_en: new Date(),
    aceptada_en: null,
    resuelta_en: null,
    mozo_asignado: null,
    reasignaciones: 0,
    historial_mozos: [],
    alerta_admin: false,
    critica: false
  };

  // ✅ Agregar a memoria primero
  state.alertas.push(alerta);

  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) {
    // Si no hay mesa, guardar sin mozo
    database.alertas.crear(alerta);
    return res.status(201).json(alerta);
  }

  // ✅ Asignar mozo (esto modifica alerta.mozo_asignado y alerta.estado)
  const mozo = asignarMozoAAlerta(alerta, mesa_id, mesa.zona_id);

  // ✅ AHORA guardar en SQLite con el mozo ya asignado
  database.alertas.crear(alerta);

  if (mozo) {
    // Notificar mozo
    notificarMozo(mozo.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

    // Notificar cliente con estado actualizado
    notificarCliente(mesa_id, 'alerta_creada', enrichAlertaConMozo(alerta));

    // Notificar admins
    notificarAdmins('alerta_creada', enrichAlertaConMozo(alerta));
  }

  res.status(201).json(enrichAlertaConMozo(alerta));
});

app.get("/api/alertas", (req, res) => {
  let filtradas = state.alertas;

  if (req.query.mozo_id) {
    filtradas = filtradas.filter(a => a.mozo_asignado === req.query.mozo_id);
  }

  if (req.query.estado) {
    filtradas = filtradas.filter(a => a.estado === req.query.estado);
  }

  // Limitar resultados por defecto
  const limit = parseInt(req.query.limit) || 100;
  const offset = parseInt(req.query.offset) || 0;

  const paginadas = filtradas.slice(offset, offset + limit);

  // ✅ Enriquecer alertas con info del mozo
  const enriquecidas = paginadas.map(a => enrichAlertaConMozo(a));

  res.json(enriquecidas);
});

app.get("/api/alertas/mesa/:mesa_id", (req, res) => {
  const { mesa_id } = req.params;

  const alertasDeMesa = state.alertas.filter(a => 
    a.mesa_id === mesa_id && 
    a.estado !== 'cancelada'
  );

  const alertasEnriquecidas = alertasDeMesa.map(enrichAlertaConMozo);

  res.json(alertasEnriquecidas);
});

app.put("/api/alertas/:id/aceptar", (req, res) => {
  const alerta = state.alertas.find(a => a.id === req.params.id);
  if (!alerta) return res.status(404).json({ error: "Alerta no encontrada" });

  // Actualizar en memoria
  alerta.aceptada_en = new Date();
  alerta.estado = "aceptada";

  // ✅ NUEVO: Actualizar en SQLite
  database.alertas.actualizar(alerta.id, {
    aceptada_en: alerta.aceptada_en,
    estado: 'aceptada'
  });

  // Enriquecer y enviar
  const alertaEnriquecida = enrichAlertaConMozo(alerta);

  // Notificar cliente
  notificarCliente(alerta.mesa_id, 'alerta_actualizada', alertaEnriquecida);

  // Notificar admins
  notificarAdmins('alerta_actualizada', alertaEnriquecida);

  console.log(`✅ Alerta ${alerta.id} aceptada y guardada en SQLite`);

  res.json(alertaEnriquecida);
});

app.put('/api/alertas/:id/atendido', (req, res) => {
  const alerta = state.alertas.find(a => a.id === req.params.id);
  if (!alerta) return res.status(404).json({ error: 'Alerta no encontrada' });

  // Actualizar en memoria
  alerta.resuelta_en = new Date();
  alerta.estado = 'atendida';

  // ✅ NUEVO: Actualizar en SQLite
  database.alertas.actualizar(alerta.id, {
    resuelta_en: alerta.resuelta_en,
    estado: 'atendida'
  });

  if (alerta.mozo_asignado) {
    const mozo = indices.mozosPorId.get(alerta.mozo_asignado);
    if (mozo) {
      mozo.alertas_activas = Math.max(0, mozo.alertas_activas - 1);

      // Persistir en SQLite
      database.mozos.actualizar(mozo.id, { alertas_activas: mozo.alertas_activas });

      const siguienteAlerta = state.alertas.find(a => 
        a.mozo_asignado === mozo.id && a.estado === 'pendiente'
      );

      if (siguienteAlerta) {
        siguienteAlerta.estado = 'en_atencion';
        mozo.alertas_activas += 1;

        // ✅ NUEVO: Persistir cambios de siguiente alerta
        database.alertas.actualizar(siguienteAlerta.id, { estado: 'en_atencion' });

        // Persistir en SQLite
        database.mozos.actualizar(mozo.id, { alertas_activas: mozo.alertas_activas });

        // Notificar mozo de nueva alerta activa
        notificarMozo(mozo.id, 'alerta_actualizada', enrichAlertaConMozo(siguienteAlerta));

        // Notificar cliente de la siguiente alerta
        notificarCliente(siguienteAlerta.mesa_id, 'alerta_actualizada', enrichAlertaConMozo(siguienteAlerta));

        console.log(`✅ Siguiente alerta activada para ${mozo.nombre}: Mesa ${indices.mesasPorId.get(siguienteAlerta.mesa_id)?.numero || '?'}`);
      }
    }
  }

  // Notificar cliente que alerta fue atendida
  notificarCliente(alerta.mesa_id, 'alerta_atendida', { alerta_id: alerta.id });

  // Notificar admins
  notificarAdmins('alerta_actualizada', enrichAlertaConMozo(alerta));

  console.log(`✅ Alerta ${alerta.id} atendida y guardada en SQLite`);

  res.json(enrichAlertaConMozo(alerta));
});

app.put('/api/alertas/:id/reasignar', (req, res) => {
  const alerta = state.alertas.find(a => a.id === req.params.id);
  if (!alerta) return res.status(404).json({ error: 'Alerta no encontrada' });

  const mozoActual = indices.mozosPorId.get(alerta.mozo_asignado);
  if (!mozoActual) return res.status(404).json({ error: 'Mozo actual no encontrado' });

  // ✅ Validar que la alerta no haya sido reasignada antes
  if (alerta.reasignaciones && alerta.reasignaciones >= 1) {
    return res.status(400).json({ 
      error: 'Límite de reasignaciones alcanzado',
      mensaje: 'Esta alerta ya fue reasignada una vez y no puede reasignarse nuevamente'
    });
  }

  // ✅ Validar que el mozo no haya excedido su límite de reasignaciones
  if (mozoActual.reasignaciones_realizadas >= 2) {
    return res.status(400).json({ 
      error: 'Límite de reasignaciones alcanzado',
      mensaje: 'Ya has reasignado 2 alertas. No puedes reasignar más alertas.'
    });
  }

  const mesa = indices.mesasPorId.get(alerta.mesa_id);
  if (!mesa) return res.status(404).json({ error: 'Mesa no encontrada' });

  // ✅ USAR función específica para reasignación (solo mozos libres/casi libres)
  const nuevoMozo = encontrarMozoParaReasignacion(mesa.id, mesa.zona_id, mozoActual.id);

  // Si el nuevo mozo es el mismo que el actual, no hay a quién reasignar
  if (!nuevoMozo || nuevoMozo.id === mozoActual.id) {
    return res.status(400).json({ 
      error: 'No hay mozos disponibles',
      mensaje: 'No hay otros mozos activos para reasignar esta alerta'
    });
  }

  console.log(`\n🔄 REASIGNACIÓN MANUAL:`);
  console.log(`   Mesa ${mesa.numero}: ${mozoActual.nombre} → ${nuevoMozo.nombre}`);
  console.log(`   Estado alerta: ${alerta.estado}`);

  // ✅ CRÍTICO: Actualizar contador del mozo actual
  const estabaActiva = (alerta.estado === 'en_atencion' || alerta.estado === 'aceptada');

  if (estabaActiva && mozoActual.alertas_activas > 0) {
    mozoActual.alertas_activas -= 1;
    // Persistir en SQLite
    database.mozos.actualizar(mozoActual.id, { alertas_activas: mozoActual.alertas_activas });
    console.log(`   ${mozoActual.nombre}: alertas_activas ${mozoActual.alertas_activas + 1} → ${mozoActual.alertas_activas}`);
  }

  // ✅ Incrementar contador de reasignaciones del mozo
  mozoActual.reasignaciones_realizadas = (mozoActual.reasignaciones_realizadas || 0) + 1;
  // Persistir en SQLite
  database.mozos.actualizar(mozoActual.id, { reasignaciones_realizadas: mozoActual.reasignaciones_realizadas });

  // ✅ Reasignar alerta al nuevo mozo
  alerta.mozo_asignado = nuevoMozo.id;
  alerta.aceptada_en = null;

  if (nuevoMozo.alertas_activas === 0) {
    alerta.estado = 'en_atencion';
    nuevoMozo.alertas_activas = 1;
    // Persistir en SQLite
    database.mozos.actualizar(nuevoMozo.id, { alertas_activas: 1 });
    console.log(`   ${nuevoMozo.nombre}: alerta pasa a EN_ATENCION (libre)`);
  } else {
    alerta.estado = 'pendiente';
    console.log(`   ${nuevoMozo.nombre}: alerta pasa a PENDIENTE (ocupado)`);
  }

  // ✅ Incrementar contador de reasignaciones de la alerta
  alerta.reasignaciones = (alerta.reasignaciones || 0) + 1;

  // ✅ NUEVO: Actualizar alerta reasignada en SQLite
  database.alertas.actualizar(alerta.id, {
    mozo_asignado: nuevoMozo.id,
    aceptada_en: null,
    estado: alerta.estado,
    reasignaciones: alerta.reasignaciones
  });

  // ✅ CRÍTICO: Activar siguiente alerta del mozo que reasignó
  if (mozoActual.alertas_activas === 0) {
    const siguienteAlerta = state.alertas.find(a => 
      a.mozo_asignado === mozoActual.id && 
      a.estado === 'pendiente'
    );

    if (siguienteAlerta) {
      siguienteAlerta.estado = 'en_atencion';
      mozoActual.alertas_activas = 1;

      // ✅ NUEVO: Persistir cambios de siguiente alerta
      database.alertas.actualizar(siguienteAlerta.id, { estado: 'en_atencion' });

      // Persistir en SQLite
      database.mozos.actualizar(mozoActual.id, { alertas_activas: 1 });

      console.log(`   ✅ Siguiente alerta activada para ${mozoActual.nombre}: Mesa ${indices.mesasPorId.get(siguienteAlerta.mesa_id)?.numero || '?'}`);

      // Notificar mozo de nueva alerta activa
      notificarMozo(mozoActual.id, 'alerta_actualizada', enrichAlertaConMozo(siguienteAlerta));

      // Notificar cliente de la siguiente alerta
      notificarCliente(siguienteAlerta.mesa_id, 'alerta_actualizada', enrichAlertaConMozo(siguienteAlerta));
    }
  }

  // ✅ NUEVO: Enviar lista COMPLETA de alertas a ambos mozos
  const alertasMozoActual = state.alertas.filter(a => 
    a.mozo_asignado === mozoActual.id && 
    (a.estado === 'pendiente' || a.estado === 'en_atencion' || a.estado === 'aceptada')
  ).map(enrichAlertaConMozo);

  const alertasNuevoMozo = state.alertas.filter(a => 
    a.mozo_asignado === nuevoMozo.id && 
    (a.estado === 'pendiente' || a.estado === 'en_atencion' || a.estado === 'aceptada')
  ).map(enrichAlertaConMozo);

  // Notificar mozo anterior con su lista actualizada
  notificarMozo(mozoActual.id, 'alertas_actualizadas', alertasMozoActual);

  // Notificar nuevo mozo con su lista actualizada
  notificarMozo(nuevoMozo.id, 'alertas_actualizadas', alertasNuevoMozo);

  // Notificar cliente del cambio
  notificarCliente(alerta.mesa_id, 'alerta_actualizada', enrichAlertaConMozo(alerta));

  // ✅ NUEVO: Notificar admins con TODAS las alertas actualizadas
  notificarAdmins('alerta_reasignada', enrichAlertaConMozo(alerta));
  notificarAdmins('alertas_actualizadas', {});

  console.log(`   Mozo ${mozoActual.nombre}: ${mozoActual.reasignaciones_realizadas}/2 reasignaciones usadas`);
  console.log(`   Alerta: ${alerta.reasignaciones}/1 reasignaciones`);
  console.log(`✅ Reasignación guardada en SQLite\n`);

  res.json({ 
    alerta: enrichAlertaConMozo(alerta),
    nuevo_mozo: nuevoMozo.nombre,
    reasignaciones_restantes: 2 - mozoActual.reasignaciones_realizadas,
    alertas_mozo_actual: alertasMozoActual.length,
    alertas_nuevo_mozo: alertasNuevoMozo.length
  });
});

// =====================================================
// CANCELAR ALERTA (CLIENTE)
// =====================================================

app.put('/api/alertas/:id/cancelar-cliente', (req, res) => {
  const { sesion_id } = req.body;
  const alerta = state.alertas.find(a => a.id === req.params.id);
  
  if (!alerta) {
    return res.status(404).json({ error: 'Alerta no encontrada' });
  }

  // Verificar que la alerta pertenece a la sesión del cliente (seguridad)
  if (alerta.sesion_id !== sesion_id) {
    return res.status(403).json({ error: 'No autorizado para cancelar esta alerta' });
  }

  // Verificar que la alerta aún puede ser cancelada
  if (alerta.estado === 'atendida' || alerta.estado === 'cancelada') {
    return res.status(400).json({ error: 'Esta alerta ya fue procesada' });
  }

  console.log(`\n❌ ALERTA CANCELADA POR CLIENTE:`);
  console.log(`   Alerta: ${alerta.id}`);
  console.log(`   Mesa: ${indices.mesasPorId.get(alerta.mesa_id)?.numero || '?'}`);
  console.log(`   Estado anterior: ${alerta.estado}`);

  const mozoAsignado = indices.mozosPorId.get(alerta.mozo_asignado);
  const estadoAnterior = alerta.estado;

  // Actualizar estado de la alerta
  alerta.estado = 'cancelada';
  alerta.cancelada_en = new Date();
  alerta.cancelada_por = 'cliente';

  // Persistir en SQLite
  database.alertas.actualizar(alerta.id, {
    estado: 'cancelada',
    cancelada_en: alerta.cancelada_en
  });

  // Actualizar contador del mozo si la alerta estaba activa
  if (mozoAsignado && (estadoAnterior === 'en_atencion' || estadoAnterior === 'aceptada')) {
    if (mozoAsignado.alertas_activas > 0) {
      mozoAsignado.alertas_activas -= 1;
      database.mozos.actualizar(mozoAsignado.id, { alertas_activas: mozoAsignado.alertas_activas });
      console.log(`   Mozo ${mozoAsignado.nombre}: alertas_activas ${mozoAsignado.alertas_activas + 1} → ${mozoAsignado.alertas_activas}`);
    }

    // Activar siguiente alerta pendiente del mozo
    if (mozoAsignado.alertas_activas === 0) {
      const siguienteAlerta = state.alertas.find(a => 
        a.mozo_asignado === mozoAsignado.id && 
        a.estado === 'pendiente'
      );

      if (siguienteAlerta) {
        siguienteAlerta.estado = 'en_atencion';
        mozoAsignado.alertas_activas = 1;
        database.alertas.actualizar(siguienteAlerta.id, { estado: 'en_atencion' });
        database.mozos.actualizar(mozoAsignado.id, { alertas_activas: 1 });
        
        console.log(`   ✅ Siguiente alerta activada: Mesa ${indices.mesasPorId.get(siguienteAlerta.mesa_id)?.numero || '?'}`);

        notificarMozo(mozoAsignado.id, 'alerta_actualizada', enrichAlertaConMozo(siguienteAlerta));
        notificarCliente(siguienteAlerta.mesa_id, 'alerta_actualizada', enrichAlertaConMozo(siguienteAlerta));
      }
    }
  }

  // Notificar al mozo que la alerta fue cancelada
  if (mozoAsignado) {
    const alertasMozo = state.alertas.filter(a => 
      a.mozo_asignado === mozoAsignado.id && 
      (a.estado === 'pendiente' || a.estado === 'en_atencion' || a.estado === 'aceptada')
    ).map(enrichAlertaConMozo);

    notificarMozo(mozoAsignado.id, 'alerta_cancelada', { 
      alerta_id: alerta.id,
      mesa_numero: indices.mesasPorId.get(alerta.mesa_id)?.numero || '?'
    });
    notificarMozo(mozoAsignado.id, 'alertas_actualizadas', alertasMozo);
  }

  // Notificar al cliente
  notificarCliente(alerta.mesa_id, 'alerta_cancelada', { alerta_id: alerta.id });

  // Notificar admins
  notificarAdmins('alerta_cancelada', enrichAlertaConMozo(alerta));

  console.log(`✅ Alerta cancelada y guardada en SQLite\n`);

  res.json({ 
    success: true, 
    mensaje: 'Solicitud cancelada correctamente' 
  });
});

// =====================================================
// ENDPOINTS DE ENCUESTAS
// =====================================================

app.post("/api/encuestas", (req, res) => {
  try {
    const encuesta_id = uuidv4();
    const encuesta = database.encuestas.crear(
      encuesta_id,
      req.body.mesa_id,
      req.body.sesion_id || null,
      req.body.calificacion_atencion,
      req.body.calificacion_platos,
      req.body.comentarios || ''
    );

    // Notificar admins de nueva encuesta
    notificarAdmins('encuesta_recibida', encuesta);

    res.status(201).json(encuesta);
  } catch (error) {
    console.error('Error al crear encuesta:', error);
    res.status(500).json({ error: 'Error al guardar la encuesta' });
  }
});

app.get('/api/encuestas', (req, res) => {
  try {
    const encuestas = database.encuestas.obtenerTodas();
    res.json(encuestas);
  } catch (error) {
    console.error('Error al obtener encuestas:', error);
    res.status(500).json({ error: 'Error al obtener encuestas' });
  }
});

// =====================================================
// ENDPOINTS DE MÉTRICAS
// =====================================================

app.get("/api/metricas", (req, res) => {
  const totalAlertas = state.alertas.length;
  const alertasAtendidas = state.alertas.filter(a => a.estado === "atendida").length;
  const alertasPendientes = state.alertas.filter(a => a.estado === "pendiente").length;

  const tiemposRespuesta = state.alertas
    .filter(a => a.aceptada_en && a.creada_en)
    .map(a => (new Date(a.aceptada_en) - new Date(a.creada_en)) / 1000);

  const tiempoPromedioSeg = tiemposRespuesta.length > 0
    ? Math.round(tiemposRespuesta.reduce((a, b) => a + b) / tiemposRespuesta.length)
    : 0;

  const promediosEncuestas = database.encuestas.obtenerPromedios();
  const satisfaccionAtencion = promediosEncuestas.satisfaccion_atencion;
  const satisfaccionPlatos = promediosEncuestas.satisfaccion_platos;

  const mesasOcupadas = Array.from(indices.mesasPorId.values()).filter(m => m.estado === 'ocupada').length;

  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  const encuestasHoy = database.encuestas.contarHoy();

  const ahora = new Date();
  const alertasCriticas = state.alertas.filter(a => 
    (a.estado === 'pendiente' || a.estado === 'en_atencion' || a.estado === 'aceptada') &&
    (ahora - new Date(a.creada_en)) >= (10 * 60 * 1000)
  ).length;

  // ✅ MIGRADO A SQLite: Rotación de mesas
  // Obtener todas las sesiones (activas y cerradas) del día de hoy
  const todasSesiones = db.prepare(`
    SELECT * FROM sesiones 
    WHERE DATE(created_at) = DATE('now')
  `).all();

  const sesionesHoy = todasSesiones.length;

  const mesasActivasTotal = Array.from(indices.mesasPorId.values()).filter(m => m.activa).length;

  const rotacionMesas = mesasActivasTotal > 0 
    ? parseFloat((sesionesHoy / mesasActivasTotal).toFixed(1)) 
    : 0;

  // ✅ NUEVO: % Eficiencia
  const eficienciaAtencion = totalAlertas > 0 
    ? Math.round((alertasAtendidas / totalAlertas) * 100) 
    : 0;

  // ✅ MIGRADO A SQLite: Ingresos totales de caja
  const ingresosTotales = db.prepare(`
    SELECT COALESCE(SUM(monto_cuenta), 0) as total 
    FROM sesiones 
    WHERE monto_cuenta > 0
  `).get().total || 0;

  res.json({
    total_alertas: totalAlertas,
    alertas_atendidas: alertasAtendidas,
    alertas_pendientes: alertasPendientes,
    tiempo_promedio_respuesta_seg: tiempoPromedioSeg,
    satisfaccion_atencion: satisfaccionAtencion,
    satisfaccion_platos: satisfaccionPlatos,
    total_encuestas: promediosEncuestas.total_encuestas,
    mozos_activos: Array.from(indices.mozosPorId.values()).filter(m => m.activo === true).length,
    mesas_ocupadas: mesasOcupadas,
    encuestas_hoy: encuestasHoy,
    alertas_criticas: alertasCriticas,
    rotacion_mesas: rotacionMesas,
    eficiencia_atencion: eficienciaAtencion,
    ingresos_totales: ingresosTotales
  });
});

// =====================================================
// ENDPOINTS DE MÓDULOS
// =====================================================

app.post('/api/modulos', (req, res) => {
  let { tipo_modulo, nombre, icono, color } = req.body;

  try {
    // Obtener módulos existentes de SQLite
    const modulosExistentes = database.modulos.obtenerTodos();

    // ✅ Validación para módulos especiales
    if (tipo_modulo === 'caja') {
      const cajaExiste = modulosExistentes.find(m => m.tipo === 'caja');
      if (cajaExiste) {
        return res.status(400).json({ 
          error: 'Ya existe un módulo de Caja. Puedes activarlo o eliminarlo antes de crear uno nuevo.' 
        });
      }

      // Forzar valores predefinidos
      nombre = 'Caja';
      icono = '💵';
      color = '#10b981';
    } else if (tipo_modulo === 'anfitrion') {
      const anfitrionExiste = modulosExistentes.find(m => m.tipo === 'anfitrion');
      if (anfitrionExiste) {
        return res.status(400).json({ 
          error: 'Ya existe un módulo de Anfitrión. Puedes activarlo o eliminarlo antes de crear uno nuevo.' 
        });
      }

      // Forzar valores predefinidos
      nombre = 'Anfitrión';
      icono = '🎩';
      color = '#6366f1';
    } else {
      // Módulo personalizado: validar que tenga nombre
      if (!nombre) {
        return res.status(400).json({ error: 'El nombre es obligatorio' });
      }

      const moduloExistente = modulosExistentes.find(m => m.nombre.toLowerCase() === nombre.toLowerCase());
      if (moduloExistente) {
        return res.status(400).json({ error: 'Ya existe un módulo con ese nombre' });
      }
    }

    // Crear módulo en SQLite
    const modulo_id = tipo_modulo || `modulo-${Date.now()}`;
    const modulo = database.modulos.crear(
      modulo_id,
      nombre,
      icono || '📦',
      tipo_modulo || 'personalizado',
      color || '#667eea',
      0, // orden
      '' // descripcion
    );

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('modulo_creado', modulo);

    res.status(201).json(modulo);
  } catch (error) {
    console.error('Error al crear módulo:', error);
    res.status(500).json({ error: 'Error al crear módulo' });
  }
});

app.get('/api/modulos', (req, res) => {
  try {
    const modulos = database.modulos.obtenerTodos();
    res.json(modulos);
  } catch (error) {
    console.error('Error al obtener módulos:', error);
    res.status(500).json({ error: 'Error al obtener módulos' });
  }
});

app.get('/api/modulos/:id', (req, res) => {
  try {
    const modulo = database.modulos.obtenerPorId(req.params.id);
    if (!modulo) return res.status(404).json({ error: 'Módulo no encontrado' });
    res.json(modulo);
  } catch (error) {
    console.error('Error al obtener módulo:', error);
    res.status(500).json({ error: 'Error al obtener módulo' });
  }
});

app.put('/api/modulos/:id', (req, res) => {
  try {
    const modulo_id = req.params.id;
    const moduloActual = database.modulos.obtenerPorId(modulo_id);

    if (!moduloActual) {
      return res.status(404).json({ error: 'Módulo no encontrado' });
    }

    const { nombre, icono, color, activo } = req.body;

    // Actualizar en SQLite
    const datosActualizar = {};
    if (nombre !== undefined) datosActualizar.nombre = nombre;
    if (icono !== undefined) datosActualizar.icono = icono;
    if (color !== undefined) datosActualizar.color = color;
    if (activo !== undefined) datosActualizar.activo = activo; // ✅ Ya no necesitamos conversión

    const moduloActualizado = database.modulos.actualizar(modulo_id, datosActualizar);

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('modulo_actualizado', moduloActualizado);

    res.json(moduloActualizado);
  } catch (error) {
    console.error('Error al actualizar módulo:', error);
    res.status(500).json({ error: 'Error al actualizar módulo', detalle: error.message });
  }
});

app.delete('/api/modulos/:id', (req, res) => {
  try {
    const modulo_id = req.params.id;
    const moduloActual = database.modulos.obtenerPorId(modulo_id);

    if (!moduloActual) {
      return res.status(404).json({ error: 'Módulo no encontrado' });
    }

    // Eliminar de SQLite
    database.modulos.eliminar(modulo_id);

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('modulo_eliminado', { id: modulo_id });

    res.json({ mensaje: 'Módulo eliminado correctamente' });
  } catch (error) {
    console.error('Error al eliminar módulo:', error);
    res.status(500).json({ error: 'Error al eliminar módulo' });
  }
});

// =====================================================
// ENDPOINTS ADICIONALES DE MÓDULOS (activar/desactivar)
// =====================================================

app.post('/api/modulos/:id/activar', (req, res) => {
  try {
    const modulo_id = req.params.id;

    console.log('✅ POST /api/modulos/:id/activar');
    console.log('   modulo_id:', modulo_id);

    const moduloActual = database.modulos.obtenerPorId(modulo_id);

    if (!moduloActual) {
      return res.status(404).json({ error: 'Módulo no encontrado' });
    }

    // Activar módulo
    const moduloActualizado = database.modulos.actualizar(modulo_id, { activo: true });

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('modulo_actualizado', moduloActualizado);

    res.json(moduloActualizado);
  } catch (error) {
    console.error('Error al activar módulo:', error);
    res.status(500).json({ error: 'Error al activar módulo', detalle: error.message });
  }
});

app.post('/api/modulos/:id/desactivar', (req, res) => {
  try {
    const modulo_id = req.params.id;

    console.log('🔴 POST /api/modulos/:id/desactivar');
    console.log('   modulo_id:', modulo_id);

    const moduloActual = database.modulos.obtenerPorId(modulo_id);

    if (!moduloActual) {
      return res.status(404).json({ error: 'Módulo no encontrado' });
    }

    // Desactivar módulo
    const moduloActualizado = database.modulos.actualizar(modulo_id, { activo: false });

    // Reconstruir índices
    reconstruirIndices();

    notificarAdmins('modulo_actualizado', moduloActualizado);

    res.json(moduloActualizado);
  } catch (error) {
    console.error('Error al desactivar módulo:', error);
    res.status(500).json({ error: 'Error al desactivar módulo', detalle: error.message });
  }
});

app.post('/api/modulos/:id/alerta-lista', (req, res) => {
  const { mesa_id } = req.body;

  const modulo = database.modulos.obtenerPorId(req.params.id);
  if (!modulo) return res.status(404).json({ error: 'Módulo no encontrado' });

  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) return res.status(404).json({ error: 'Mesa no encontrada' });

  // ✅ MIGRADO A SQLite: Buscar sesión pero permitir continuar sin ella
  const sesion = database.sesiones.obtenerActivaPorMesa(mesa_id);
  const sesion_id = sesion ? sesion.sesion_id : null;

  const alerta = {
    id: uuidv4(),
    mesa_id,
    sesion_id: sesion_id,  // ✅ Puede ser null
    tipo: 'modulo_listo',
    modulo_id: modulo.id,
    modulo_nombre: modulo.nombre,
    modulo_icono: modulo.icono,
    modulo_color: modulo.color,
    prioridad: 'normal',
    estado: 'pendiente',
    creada_en: new Date(),
    aceptada_en: null,
    resuelta_en: null,
    mozo_asignado: null
  };

  // ✅ Agregar a memoria primero
  state.alertas.push(alerta);

  const mozo = asignarMozoAAlerta(alerta, mesa_id, mesa.zona_id);

  // ✅ AHORA guardar en SQLite con el mozo ya asignado
  database.alertas.crear(alerta);

  if (mozo) {
    notificarMozo(mozo.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

    // ✅ CAMBIO: Solo notificar cliente si hay sesión activa
    if (sesion_id) {
      notificarCliente(mesa_id, 'alerta_creada', enrichAlertaConMozo(alerta));
    }

    notificarAdmins('alerta_creada', enrichAlertaConMozo(alerta));

    const zona = indices.zonasPorId.get(mesa.zona_id);
    if (zona && zona.modo === 'asignacion_automatica') {
      notificarAdmins('mesas_actualizadas', {
        zona_id: zona.id
      });
    }

    console.log(`✅ Alerta de ${modulo.nombre} creada para Mesa ${mesa.numero} → ${mozo.nombre}${!sesion_id ? ' (sin sesión activa)' : ''}`);
  } else {
    console.log(`⚠️ Alerta de ${modulo.nombre} creada para Mesa ${mesa.numero} pero no hay mozos disponibles`);
  }

  res.status(201).json(enrichAlertaConMozo(alerta));
});

// =====================================================
// ENDPOINT DE CAJA
// =====================================================

app.post('/api/caja/solicitar-cuenta', (req, res) => {
  const { mesa_id, monto_cuenta } = req.body;

  if (!mesa_id || !monto_cuenta) {
    return res.status(400).json({ error: 'Faltan datos obligatorios' });
  }

  if (monto_cuenta <= 0) {
    return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
  }

  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) return res.status(404).json({ error: 'Mesa no encontrada' });

  // ✅ MIGRADO A SQLite
  const sesion = database.sesiones.obtenerActivaPorMesa(mesa_id);
  if (!sesion) {
    return res.status(400).json({ error: 'No hay sesión activa en esta mesa' });
  }

  // Guardar monto en la sesión (SQLite)
  db.prepare(`
    UPDATE sesiones 
    SET monto_cuenta = ?
    WHERE sesion_id = ?
  `).run(parseFloat(monto_cuenta), sesion.sesion_id);

  // Crear alerta tipo "cuenta"
  const alerta = {
    id: uuidv4(),
    mesa_id,
    sesion_id: sesion.id,
    tipo: 'cuenta',
    monto: parseFloat(monto_cuenta),
    prioridad: 'normal',
    estado: 'pendiente',
    creada_en: new Date(),
    aceptada_en: null,
    resuelta_en: null,
    mozo_asignado: null
  };

  // ✅ Agregar a memoria primero
  state.alertas.push(alerta);

  const mozo = asignarMozoAAlerta(alerta, mesa_id, mesa.zona_id);

  // ✅ AHORA guardar en SQLite con el mozo ya asignado
  database.alertas.crear(alerta);

  if (mozo) {
    // Notificar mozo
    notificarMozo(mozo.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

    // Notificar cliente
    notificarCliente(mesa_id, 'alerta_creada', enrichAlertaConMozo(alerta));

    // Notificar admins
    notificarAdmins('alerta_creada', enrichAlertaConMozo(alerta));

    console.log(`💰 Cuenta solicitada: Mesa ${mesa.numero} - $${monto_cuenta} → ${mozo.nombre}`);
  } else {
    console.log(`⚠️ Cuenta solicitada: Mesa ${mesa.numero} - $${monto_cuenta} pero no hay mozos disponibles`);
  }

  res.status(201).json({
    alerta: enrichAlertaConMozo(alerta),
    sesion: {
      id: sesion.sesion_id,
      sesion_id: sesion.sesion_id,
      monto_cuenta: parseFloat(monto_cuenta),
      cuenta_solicitada_en: new Date()
    }
  });
});

// ✅ NUEVO: Solicitar cuenta sin sesión (cliente presencial)
app.post('/api/caja/solicitar-cuenta-sin-sesion', (req, res) => {
  const { mesa_id, monto_cuenta } = req.body;

  if (!mesa_id || !monto_cuenta) {
    return res.status(400).json({ error: 'Faltan datos obligatorios' });
  }

  if (monto_cuenta <= 0) {
    return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
  }

  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) return res.status(404).json({ error: 'Mesa no encontrada' });

  if (!mesa.activa) {
    return res.status(400).json({ error: 'La mesa no está activa' });
  }

  // Crear alerta de cuenta SIN sesión
  const alerta = {
    id: uuidv4(),
    mesa_id,
    sesion_id: null, // ← Sin sesión
    tipo: 'cuenta',
    monto: parseFloat(monto_cuenta),
    prioridad: 'normal',
    estado: 'pendiente',
    creada_en: new Date(),
    aceptada_en: null,
    resuelta_en: null,
    mozo_asignado: null, // ← Se asignará automáticamente
    cliente_presencial: true // ← Marcar que es cliente presencial
  };

  // ✅ Agregar a memoria primero
  state.alertas.push(alerta);

  // ✅ USAR LA FUNCIÓN EXISTENTE para asignar mozo inteligentemente
  const mozo = asignarMozoAAlerta(alerta, mesa_id, mesa.zona_id);

  // ✅ AHORA guardar en SQLite con el mozo ya asignado (si se asignó)
  if (mozo) {
    database.alertas.crear(alerta);
  }

  if (!mozo) {
    // Si no hay mozos disponibles, eliminar la alerta
    const index = state.alertas.findIndex(a => a.id === alerta.id);
    if (index !== -1) state.alertas.splice(index, 1);

    return res.status(400).json({ 
      error: 'No hay mozos disponibles en este momento',
      sugerencia: 'Por favor, active mozos o intente más tarde'
    });
  }

  // Notificar mozo
  notificarMozo(mozo.id, 'nueva_alerta', enrichAlertaConMozo(alerta));

  // Notificar admins
  notificarAdmins('alerta_creada', enrichAlertaConMozo(alerta));

  console.log(`💰 Cuenta sin sesión: Mesa ${mesa.numero} - $${monto_cuenta} → ${mozo.nombre} (cliente presencial)`);

  res.status(201).json({
    alerta: enrichAlertaConMozo(alerta),
    mozo_asignado: mozo.nombre,
    mensaje: 'Cuenta registrada y mozo notificado'
  });
});

// =====================================================
// ENDPOINTS DE ANFITRIÓN
// =====================================================

app.post('/api/anfitrion/iniciar-sesion', (req, res) => {
  const { mesa_id } = req.body;

  if (!mesa_id) {
    return res.status(400).json({ error: 'Falta el ID de la mesa' });
  }

  const mesa = indices.mesasPorId.get(mesa_id);
  if (!mesa) return res.status(404).json({ error: 'Mesa no encontrada' });

  if (!mesa.activa) {
    return res.status(400).json({ error: 'La mesa no está activa' });
  }

  // ✅ MIGRADO A SQLite: Verificar si hay sesión anterior
  const sesionAnterior = database.sesiones.obtenerActivaPorMesa(mesa_id);

  if (sesionAnterior) {
    // Cerrar sesión anterior SIN crear alerta de limpieza
    database.sesiones.cerrar(sesionAnterior.sesion_id);

    // Cancelar alertas de la sesión anterior
    const alertasAntiguas = state.alertas.filter(a => 
      a.sesion_id === sesionAnterior.sesion_id && 
      a.estado !== 'atendida'
    );

    alertasAntiguas.forEach(a => {
      const estabaActiva = (a.estado === 'en_atencion' || a.estado === 'aceptada');
      a.estado = 'cancelada';

      if (estabaActiva && a.mozo_asignado) {
        const mozo = indices.mozosPorId.get(a.mozo_asignado);
        if (mozo) {
          mozo.alertas_activas = Math.max(0, mozo.alertas_activas - 1);
          // Persistir en SQLite
          database.mozos.actualizar(mozo.id, { alertas_activas: mozo.alertas_activas });
        }
      }

      if (a.mozo_asignado) {
        notificarMozo(a.mozo_asignado, 'alerta_cancelada', { alerta_id: a.id });
      }
    });

    console.log(`🎩 Sesión anterior cerrada (Anfitrión): Mesa ${mesa.numero}`);
  }

  // ✅ MIGRADO A SQLite: Crear nueva sesión de anfitrión
  const sesion_id = uuidv4();
  const sesion = database.sesiones.crear(sesion_id, mesa_id, "Anfitrión");

  // Marcar como sesión de anfitrión
  database.sesiones.actualizarCreadaPor(sesion_id, "anfitrion");

  // Agregar campos para compatibilidad
  sesion.id = sesion.sesion_id;
  sesion.comensales_incorporados = [];
  sesion.estado = "activa";
  sesion.creada_en = new Date();
  sesion.cerrada_en = null;
  sesion.creada_por = "anfitrion";

  // Actualizar estado de mesa
    mesa.estado = "ocupada";
    database.mesas.actualizar(mesa_id, { estado: "ocupada" });
    reconstruirIndices();

    // Formatear respuesta (ANTES de usar)
    const sesionFormateada = {
      id: sesion.sesion_id,
      sesion_id: sesion.sesion_id,
      mesa_id: sesion.mesa_id,
      nombre_comensal_principal: sesion.nombre_comensal_principal,
      comensales_incorporados: sesion.comensales_incorporados || [],
      estado: "activa",
      creada_en: sesion.created_at || new Date(),
      cerrada_en: null,
      creada_por: "anfitrion"
    };

    // Notificar admins y módulos (DESPUÉS de declarar sesionFormateada)
    notificarAdmins('sesion_creada', sesionFormateada);
    notificarTodos('mesas_actualizadas', {});

    console.log(`🎩 Sesión iniciada por Anfitrión: Mesa ${mesa.numero}`);

    res.status(201).json(sesionFormateada);
  });

// =====================================================
// INICIAR SERVIDOR
// =====================================================

const PORT = process.env.PORT || 5000;

// ✅ PASO 1: Inicializar base de datos
database.initDatabase();
console.log('✅ Base de datos SQLite inicializada');

// ✅ PASO 2: Reconstruir índices (ANTES de cargar alertas)
reconstruirIndices();
console.log('✅ Índices reconstruidos');
console.log(`   Mozos en índice: ${indices.mozosPorId.size}`);
console.log(`   Mesas en índice: ${indices.mesasPorId.size}`);

// ✅ PASO 3: Cargar alertas (DESPUÉS de tener los índices listos)
try {
  const alertasActivas = database.alertas.obtenerActivas();
  state.alertas = alertasActivas;

  // ✅ TEST: Verificar enriquecimiento
  if (alertasActivas.length > 0) {
    console.log(`\n🧪 TEST DE ENRIQUECIMIENTO:`);
    const primeraAlerta = alertasActivas[0];

    console.log(`\n1️⃣ Alerta ORIGINAL desde SQLite:`);
    console.log(`   ID: ${primeraAlerta.id}`);
    console.log(`   Mesa ID: ${primeraAlerta.mesa_id}`);
    console.log(`   Mesa número: ${primeraAlerta.mesa_numero}`);
    console.log(`   Mozo asignado: ${primeraAlerta.mozo_asignado}`);
    console.log(`   Estado: ${primeraAlerta.estado}`);
    console.log(`   Tipo fecha creada_en: ${typeof primeraAlerta.creada_en}`);
    console.log(`   Fecha creada_en: ${primeraAlerta.creada_en}`);

    console.log(`\n2️⃣ Buscando mozo en índice:`);
    console.log(`   ¿Mozo existe en índice? ${indices.mozosPorId.has(primeraAlerta.mozo_asignado)}`);
    const mozoEncontrado = indices.mozosPorId.get(primeraAlerta.mozo_asignado);
    if (mozoEncontrado) {
      console.log(`   Mozo encontrado: ${mozoEncontrado.nombre}`);
      console.log(`   Zona del mozo: ${mozoEncontrado.zona_id}`);
    } else {
      console.log(`   ❌ MOZO NO ENCONTRADO`);
      console.log(`   Mozos disponibles en índice:`);
      Array.from(indices.mozosPorId.entries()).forEach(([id, mozo]) => {
        console.log(`      - ${id}: ${mozo.nombre}`);
      });
    }

    console.log(`\n3️⃣ Enriqueciendo alerta con enrichAlertaConMozo():`);
    const alertaEnriquecida = enrichAlertaConMozo(primeraAlerta);
    console.log(`   ID: ${alertaEnriquecida.id}`);
    console.log(`   Mesa número: ${alertaEnriquecida.mesa_numero}`);
    console.log(`   Mozo asignado: ${alertaEnriquecida.mozo_asignado}`);
    console.log(`   Mozo nombre: ${alertaEnriquecida.mozo_nombre}`);
    console.log(`   Mozo zona: ${alertaEnriquecida.mozo_zona_id}`);

    if (!alertaEnriquecida.mozo_nombre) {
      console.log(`\n   ❌ ERROR: mozo_nombre es NULL después de enriquecer`);
    } else {
      console.log(`\n   ✅ Alerta enriquecida correctamente`);
    }
  }

  console.log(`\n✅ ${alertasActivas.length} alertas activas cargadas desde SQLite`);

  // ✅ DEBUG: Mostrar detalles de las alertas cargadas
  if (alertasActivas.length > 0) {
    console.log(`\n📋 ALERTAS CARGADAS:`);
    alertasActivas.forEach((a, i) => {
      console.log(`   ${i + 1}. ID: ${a.id}`);
      console.log(`      Mesa: ${a.mesa_id} (número: ${a.mesa_numero || 'N/A'})`);
      console.log(`      Tipo: ${a.tipo}`);
      console.log(`      Estado: ${a.estado}`);
      console.log(`      Mozo asignado: ${a.mozo_asignado || 'sin asignar'}`);

      // ✅ Verificar si el mozo existe en el índice
      if (a.mozo_asignado) {
        const mozoEnIndice = indices.mozosPorId.get(a.mozo_asignado);
        console.log(`      Mozo en índice: ${mozoEnIndice ? `✅ ${mozoEnIndice.nombre}` : '❌ NO ENCONTRADO'}`);
      }
      console.log('');
    });
  }

  // ✅ Notificar a mozos conectados (cuando se conecten)
  if (alertasActivas.length > 0) {
    setTimeout(() => {
      const alertasPorMozo = {};
      alertasActivas.forEach(alerta => {
        if (alerta.mozo_asignado) {
          if (!alertasPorMozo[alerta.mozo_asignado]) {
            alertasPorMozo[alerta.mozo_asignado] = [];
          }
          alertasPorMozo[alerta.mozo_asignado].push(alerta);
        }
      });

      console.log(`📢 ${Object.keys(alertasPorMozo).length} mozos tienen alertas pendientes`);
    }, 1000);
  }
} catch (error) {
  console.error('⚠️ Error al cargar alertas:', error);
  state.alertas = [];
}

// ✅ PASO 4: Iniciar servidor
server.listen(PORT, () => {
  console.log(`\n🚀 Servidor corriendo en puerto ${PORT}`);
  console.log(`📡 WebSocket habilitado en ws://localhost:${PORT}`);
});