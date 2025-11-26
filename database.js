// =======================================================
// ATENDO - DATABASE MANAGER (SQLite)
// =======================================================

const Database = require('better-sqlite3');
const path = require('path');

// Crear/abrir base de datos
const db = new Database(path.join(__dirname, 'atendo.db'), { verbose: console.log });

// Habilitar foreign keys
db.pragma('foreign_keys = ON');

// =======================================================
// CREAR TABLAS
// =======================================================

function initDatabase() {
  console.log('📦 Inicializando base de datos...');

  // Tabla: zonas
  db.exec(`
    CREATE TABLE IF NOT EXISTS zonas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre TEXT NOT NULL UNIQUE,
      descripcion TEXT DEFAULT '',
      modo TEXT DEFAULT 'libre',
      max_alertas_cola INTEGER DEFAULT 5,
      estado TEXT DEFAULT 'activa',
      created_at DATETIME DEFAULT (datetime('now')),
      updated_at DATETIME DEFAULT (datetime('now'))
    )
  `);

  // Tabla: mesas
  db.exec(`
    CREATE TABLE IF NOT EXISTS mesas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mesa_id TEXT NOT NULL UNIQUE,
      codigo TEXT NOT NULL UNIQUE,
      numero INTEGER NOT NULL,
      zona_id INTEGER,
      capacidad INTEGER DEFAULT 4,
      estado TEXT DEFAULT 'disponible',
      activa INTEGER DEFAULT 1,
      mozo_asignado_id TEXT,
      created_at DATETIME DEFAULT (datetime('now')),
      FOREIGN KEY (zona_id) REFERENCES zonas(id) ON DELETE SET NULL
    )
  `);

  // Tabla: sesiones
  db.exec(`
    CREATE TABLE IF NOT EXISTS sesiones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sesion_id TEXT NOT NULL UNIQUE,
      mesa_id TEXT NOT NULL,
      nombre_comensal_principal TEXT NOT NULL,
      comensales_incorporados TEXT DEFAULT '[]',
      estado TEXT DEFAULT 'activa',
      creada_por TEXT,
      monto_cuenta REAL DEFAULT 0,
      created_at DATETIME DEFAULT (datetime('now')),
      closed_at DATETIME,
      FOREIGN KEY (mesa_id) REFERENCES mesas(mesa_id) ON DELETE CASCADE
    )
  `);

  // Tabla: alertas
  db.exec(`
    CREATE TABLE IF NOT EXISTS alertas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alerta_id TEXT NOT NULL UNIQUE,
      mesa_id TEXT NOT NULL,
      sesion_id TEXT,
      tipo TEXT NOT NULL,
      prioridad TEXT NOT NULL,
      estado TEXT DEFAULT 'pendiente',
      mozo_asignado TEXT,
      zona_asignada INTEGER,
      created_at DATETIME DEFAULT (datetime('now')),
      accepted_at DATETIME,
      completed_at DATETIME,
      notas TEXT,
      FOREIGN KEY (mesa_id) REFERENCES mesas(mesa_id) ON DELETE CASCADE,
      FOREIGN KEY (sesion_id) REFERENCES sesiones(sesion_id) ON DELETE SET NULL,
      FOREIGN KEY (zona_asignada) REFERENCES zonas(id) ON DELETE SET NULL
    )
  `);

  // =====================================================
  // AGREGAR COLUMNAS FALTANTES A ALERTAS (si no existen)
  // =====================================================

  // Función helper para agregar columna solo si no existe
  const agregarColumnaSegura = (nombreColumna, definicion) => {
    try {
      db.exec(`ALTER TABLE alertas ADD COLUMN ${nombreColumna} ${definicion}`);
      console.log(`  ✅ Columna '${nombreColumna}' agregada`);
    } catch (error) {
      // Columna ya existe, ignorar
      if (!error.message.includes('duplicate column')) {
        console.error(`  ⚠️ Error al agregar '${nombreColumna}':`, error.message);
      }
    }
  };

  console.log('🔧 Verificando columnas de alertas...');

  // Campos para control de reasignaciones
  agregarColumnaSegura('reasignaciones', 'INTEGER DEFAULT 0');
  agregarColumnaSegura('historial_mozos', "TEXT DEFAULT '[]'");

  // Campos para alertas especiales
  agregarColumnaSegura('alerta_admin', 'INTEGER DEFAULT 0');
  agregarColumnaSegura('critica', 'INTEGER DEFAULT 0');

  // Campos para alertas de módulos (cocina, bar, etc.)
  agregarColumnaSegura('modulo_id', 'TEXT');
  agregarColumnaSegura('modulo_nombre', 'TEXT');
  agregarColumnaSegura('modulo_icono', 'TEXT');
  agregarColumnaSegura('modulo_color', 'TEXT');

  // Campo para alertas de cuenta (monto a pagar)
  agregarColumnaSegura('monto', 'REAL');

  // Campo para cliente presencial (sin sesión QR)
  agregarColumnaSegura('cliente_presencial', 'INTEGER DEFAULT 0');

  console.log('✅ Verificación de columnas completada');

  // Tabla: mozos
  db.exec(`
    CREATE TABLE IF NOT EXISTS mozos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mozo_id TEXT NOT NULL UNIQUE,
      nombre TEXT NOT NULL,
      zona_id INTEGER,
      estado TEXT DEFAULT 'disponible',
      activo INTEGER DEFAULT 1,
      alertas_activas INTEGER DEFAULT 0,
      mesas_asignadas TEXT DEFAULT '[]',
      reasignaciones_realizadas INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT (datetime('now')),
      FOREIGN KEY (zona_id) REFERENCES zonas(id) ON DELETE SET NULL
    )
  `);

  // Tabla: modulos
  db.exec(`
    CREATE TABLE IF NOT EXISTS modulos (
      id TEXT PRIMARY KEY,
      nombre TEXT NOT NULL,
      icono TEXT NOT NULL,
      tipo TEXT NOT NULL,
      color TEXT NOT NULL,
      activo INTEGER DEFAULT 1,
      orden INTEGER DEFAULT 0,
      descripcion TEXT DEFAULT '',
      created_at DATETIME DEFAULT (datetime('now'))
    )
  `);

  // Tabla: encuestas
  db.exec(`
    CREATE TABLE IF NOT EXISTS encuestas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      encuesta_id TEXT NOT NULL UNIQUE,
      mesa_id TEXT NOT NULL,
      sesion_id TEXT,
      calificacion_atencion INTEGER NOT NULL,
      calificacion_platos INTEGER NOT NULL,
      comentarios TEXT DEFAULT '',
      created_at DATETIME DEFAULT (datetime('now')),
      FOREIGN KEY (mesa_id) REFERENCES mesas(mesa_id) ON DELETE CASCADE,
      FOREIGN KEY (sesion_id) REFERENCES sesiones(sesion_id) ON DELETE SET NULL
    )
  `);

  console.log('✅ Tablas creadas correctamente');

  modulos.inicializarModulosDefault();
}

// =======================================================
// FUNCIONES DE ZONAS
// =======================================================

const zonas = {
  // Crear zona
  crear: (nombre, descripcion = '', modo = 'libre', max_alertas_cola = 5) => {
    const stmt = db.prepare(`
      INSERT INTO zonas (nombre, descripcion, modo, max_alertas_cola)
      VALUES (?, ?, ?, ?)
    `);
    const result = stmt.run(nombre, descripcion, modo, max_alertas_cola);
    return { 
      id: result.lastInsertRowid, 
      nombre,
      descripcion,
      modo,
      max_alertas_cola,
      estado: 'activa'
    };
  },

  // Obtener todas las zonas
  obtenerTodas: () => {
    const stmt = db.prepare('SELECT * FROM zonas ORDER BY nombre');
    return stmt.all();
  },

  // Obtener zona por ID
  obtenerPorId: (id) => {
    const stmt = db.prepare('SELECT * FROM zonas WHERE id = ?');
    return stmt.get(id);
  },

  // ✅ AGREGAR ESTA FUNCIÓN AQUÍ
  actualizar: (id, datos) => {
    const campos = [];
    const valores = [];

    if (datos.nombre !== undefined) {
      campos.push('nombre = ?');
      valores.push(datos.nombre);
    }
    if (datos.descripcion !== undefined) {
      campos.push('descripcion = ?');
      valores.push(datos.descripcion);
    }
    if (datos.modo !== undefined) {
      campos.push('modo = ?');
      valores.push(datos.modo);
    }
    if (datos.max_alertas_cola !== undefined) {
      campos.push('max_alertas_cola = ?');
      valores.push(datos.max_alertas_cola);
    }

    if (campos.length === 0) return zonas.obtenerPorId(id);

    campos.push("updated_at = datetime('now', 'localtime')");
    valores.push(id);

    const stmt = db.prepare(`
      UPDATE zonas SET ${campos.join(', ')} WHERE id = ?
    `);
    stmt.run(...valores);

    return zonas.obtenerPorId(id);
  },

  // Eliminar zona
  eliminar: (id) => {
    const stmt = db.prepare('DELETE FROM zonas WHERE id = ?');
    return stmt.run(id);
  }
};

// =======================================================
// FUNCIONES DE MESAS
// =======================================================

const mesas = {
  // Crear mesa
  crear: (mesa_id, codigo, numero, zona_id, capacidad = 4) => {
    const stmt = db.prepare(`
      INSERT INTO mesas (mesa_id, codigo, numero, zona_id, capacidad)
      VALUES (?, ?, ?, ?, ?)
    `);
    const result = stmt.run(mesa_id, codigo, numero, zona_id, capacidad);
    return { 
      id: result.lastInsertRowid, 
      mesa_id, 
      codigo,
      numero, 
      zona_id, 
      capacidad,
      estado: 'disponible',
      activa: true,
      mozo_asignado_id: null
    };
  },

  // Obtener todas las mesas
  obtenerTodas: () => {
    const stmt = db.prepare(`
      SELECT m.*, z.nombre as zona_nombre
      FROM mesas m
      LEFT JOIN zonas z ON m.zona_id = z.id
      ORDER BY m.numero
    `);
    return stmt.all();
  },

  // Obtener mesa por ID
  obtenerPorId: (mesa_id) => {
    const stmt = db.prepare(`
      SELECT m.*, z.nombre as zona_nombre
      FROM mesas m
      LEFT JOIN zonas z ON m.zona_id = z.id
      WHERE m.mesa_id = ?
    `);
    return stmt.get(mesa_id);
  },

  // Actualizar mesa
  actualizar: (mesa_id, datos) => {
    const campos = [];
    const valores = [];

    if (datos.numero !== undefined) {
      campos.push('numero = ?');
      valores.push(datos.numero);
    }
    if (datos.zona_id !== undefined) {
      campos.push('zona_id = ?');
      valores.push(datos.zona_id);
    }
    if (datos.capacidad !== undefined) {
      campos.push('capacidad = ?');
      valores.push(datos.capacidad);
    }
    if (datos.estado !== undefined) {
      campos.push('estado = ?');
      valores.push(datos.estado);
    }
    if (datos.mozo_asignado_id !== undefined) {
      campos.push('mozo_asignado_id = ?');
      valores.push(datos.mozo_asignado_id);
    }

    if (campos.length === 0) return;

    valores.push(mesa_id);

    const stmt = db.prepare(`
      UPDATE mesas SET ${campos.join(', ')} WHERE mesa_id = ?
    `);
    return stmt.run(...valores);
  },

  // Eliminar mesa
  eliminar: (mesa_id) => {
    const stmt = db.prepare('DELETE FROM mesas WHERE mesa_id = ?');
    return stmt.run(mesa_id);
  }
};

// =======================================================
// FUNCIONES DE SESIONES
// =======================================================

const sesiones = {
  // Crear sesión
  crear: (sesion_id, mesa_id, nombre_comensal_principal) => {
    const stmt = db.prepare(`
      INSERT INTO sesiones (sesion_id, mesa_id, nombre_comensal_principal)
      VALUES (?, ?, ?)
    `);
    const result = stmt.run(sesion_id, mesa_id, nombre_comensal_principal);

    // ✅ Obtener la sesión completa con created_at
    return sesiones.obtenerPorId(sesion_id);
  },

  // Obtener sesión activa de una mesa
  obtenerActivaPorMesa: (mesa_id) => {
    const stmt = db.prepare(`
      SELECT * FROM sesiones
      WHERE mesa_id = ? AND estado = 'activa'
      ORDER BY created_at DESC
      LIMIT 1
    `);
    const sesion = stmt.get(mesa_id);
    if (sesion) {
      sesion.comensales_incorporados = JSON.parse(sesion.comensales_incorporados || '[]');
    }
    return sesion;
  },

  // Obtener sesión por ID
  obtenerPorId: (sesion_id) => {
    const stmt = db.prepare('SELECT * FROM sesiones WHERE sesion_id = ?');
    const sesion = stmt.get(sesion_id);
    if (sesion) {
      sesion.comensales_incorporados = JSON.parse(sesion.comensales_incorporados || '[]');
    }
    return sesion;
  },

  // Agregar comensal
  agregarComensal: (sesion_id, nombre_comensal) => {
    const sesion = sesiones.obtenerPorId(sesion_id);
    if (!sesion) return null;

    const comensales = sesion.comensales_incorporados;
    comensales.push(nombre_comensal);

    const stmt = db.prepare(`
      UPDATE sesiones SET comensales_incorporados = ?
      WHERE sesion_id = ?
    `);
    stmt.run(JSON.stringify(comensales), sesion_id);

    return sesiones.obtenerPorId(sesion_id);
  },

  // Cerrar sesión
  cerrar: (sesion_id) => {
    const stmt = db.prepare(`
      UPDATE sesiones
      SET estado = 'cerrada', closed_at = datetime('now')
      WHERE sesion_id = ?
    `);
    return stmt.run(sesion_id);
  },

  // Obtener todas las sesiones activas
    obtenerActivas: () => {
      const stmt = db.prepare(`
        SELECT s.*, m.numero as mesa_numero
        FROM sesiones s
        LEFT JOIN mesas m ON s.mesa_id = m.mesa_id
        WHERE s.estado = 'activa'
        ORDER BY s.created_at DESC
      `);
      const sesiones = stmt.all();
      return sesiones.map(s => {
        s.comensales_incorporados = JSON.parse(s.comensales_incorporados || '[]');
        return s;
      });
    },

    // Actualizar titular (cuando el titular se va y hay comensales)
    actualizarTitular: (sesion_id, nuevo_titular) => {
      const stmt = db.prepare(`
        UPDATE sesiones 
        SET nombre_comensal_principal = ?
        WHERE sesion_id = ?
      `);
      return stmt.run(nuevo_titular, sesion_id);
    },

    // Actualizar comensales incorporados
    actualizarComensales: (sesion_id, comensales_array) => {
      const stmt = db.prepare(`
        UPDATE sesiones 
        SET comensales_incorporados = ?
        WHERE sesion_id = ?
      `);
      return stmt.run(JSON.stringify(comensales_array), sesion_id);
    },

    // Actualizar campo creada_por
    actualizarCreadaPor: (sesion_id, creada_por) => {
      const stmt = db.prepare(`
        UPDATE sesiones 
        SET creada_por = ?
        WHERE sesion_id = ?
      `);
      return stmt.run(creada_por, sesion_id);
    }
  };

// =======================================================
// FUNCIONES DE ALERTAS
// =======================================================

const alertas = {
  // Crear alerta COMPLETA (ahora acepta objeto completo)
  crear: (alertaCompleta) => {
    const stmt = db.prepare(`
      INSERT INTO alertas (
        alerta_id, mesa_id, sesion_id, tipo, prioridad, estado,
        mozo_asignado, zona_asignada, reasignaciones, historial_mozos,
        alerta_admin, critica, modulo_id, modulo_nombre, modulo_icono,
        modulo_color, monto, cliente_presencial, notas
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      alertaCompleta.id,
      alertaCompleta.mesa_id,
      alertaCompleta.sesion_id || null,
      alertaCompleta.tipo,
      alertaCompleta.prioridad,
      alertaCompleta.estado || 'pendiente',
      alertaCompleta.mozo_asignado || null,
      alertaCompleta.zona_asignada || null,
      alertaCompleta.reasignaciones || 0,
      JSON.stringify(alertaCompleta.historial_mozos || []),
      alertaCompleta.alerta_admin ? 1 : 0,
      alertaCompleta.critica ? 1 : 0,
      alertaCompleta.modulo_id || null,
      alertaCompleta.modulo_nombre || null,
      alertaCompleta.modulo_icono || null,
      alertaCompleta.modulo_color || null,
      alertaCompleta.monto || null,
      alertaCompleta.cliente_presencial ? 1 : 0,
      alertaCompleta.notas || null
    );

    return alertaCompleta;
  },

  // Obtener todas las alertas (formato compatible con código actual)
  obtenerTodas: () => {
    const stmt = db.prepare(`
      SELECT a.*, m.numero as mesa_numero, z.nombre as zona_nombre
      FROM alertas a
      LEFT JOIN mesas m ON a.mesa_id = m.mesa_id
      LEFT JOIN zonas z ON a.zona_asignada = z.id
      ORDER BY a.created_at DESC
    `);

    const alertas = stmt.all();

    // Convertir formato SQLite a formato esperado por el frontend
    return alertas.map(a => ({
      id: a.alerta_id,
      mesa_id: a.mesa_id,
      sesion_id: a.sesion_id,
      tipo: a.tipo,
      prioridad: a.prioridad,
      estado: a.estado,
      creada_en: new Date(a.created_at), // ✅ Convertir a Date
      aceptada_en: a.accepted_at ? new Date(a.accepted_at) : null, // ✅ Convertir a Date
      resuelta_en: a.completed_at ? new Date(a.completed_at) : null, // ✅ Convertir a Date
      mozo_asignado: a.mozo_asignado,
      zona_asignada: a.zona_asignada,
      reasignaciones: a.reasignaciones || 0,
      historial_mozos: JSON.parse(a.historial_mozos || '[]'),
      alerta_admin: a.alerta_admin === 1,
      critica: a.critica === 1,
      modulo_id: a.modulo_id,
      modulo_nombre: a.modulo_nombre,
      modulo_icono: a.modulo_icono,
      modulo_color: a.modulo_color,
      monto: a.monto,
      cliente_presencial: a.cliente_presencial === 1,
      notas: a.notas,
      // Campos extras del JOIN
      mesa_numero: a.mesa_numero,
      zona_nombre: a.zona_nombre
    }));
  },

  // Obtener alertas activas (pendientes, en_atencion, aceptadas)
  obtenerActivas: () => {
    const stmt = db.prepare(`
      SELECT a.*, m.numero as mesa_numero, z.nombre as zona_nombre
      FROM alertas a
      LEFT JOIN mesas m ON a.mesa_id = m.mesa_id
      LEFT JOIN zonas z ON a.zona_asignada = z.id
      WHERE a.estado IN ('pendiente', 'en_atencion', 'aceptada')
      ORDER BY 
        CASE a.prioridad
          WHEN 'critica' THEN 1
          WHEN 'alta' THEN 2
          WHEN 'normal' THEN 3
        END,
        a.created_at ASC
    `);

    const alertas = stmt.all();
    return alertas.map(a => ({
      id: a.alerta_id,
      mesa_id: a.mesa_id,
      sesion_id: a.sesion_id,
      tipo: a.tipo,
      prioridad: a.prioridad,
      estado: a.estado,
      creada_en: new Date(a.created_at), // ✅ Convertir a Date
      aceptada_en: a.accepted_at ? new Date(a.accepted_at) : null, // ✅ Convertir a Date
      resuelta_en: a.completed_at ? new Date(a.completed_at) : null, // ✅ Convertir a Date
      mozo_asignado: a.mozo_asignado,
      zona_asignada: a.zona_asignada,
      reasignaciones: a.reasignaciones || 0,
      historial_mozos: JSON.parse(a.historial_mozos || '[]'),
      alerta_admin: a.alerta_admin === 1,
      critica: a.critica === 1,
      modulo_id: a.modulo_id,
      modulo_nombre: a.modulo_nombre,
      modulo_icono: a.modulo_icono,
      modulo_color: a.modulo_color,
      monto: a.monto,
      cliente_presencial: a.cliente_presencial === 1,
      mesa_numero: a.mesa_numero,
      zona_nombre: a.zona_nombre
    }));
  },

  // Obtener alerta por ID
  obtenerPorId: (alerta_id) => {
    const stmt = db.prepare(`
      SELECT a.*, m.numero as mesa_numero, z.nombre as zona_nombre
      FROM alertas a
      LEFT JOIN mesas m ON a.mesa_id = m.mesa_id
      LEFT JOIN zonas z ON a.zona_asignada = z.id
      WHERE a.alerta_id = ?
    `);

    const a = stmt.get(alerta_id);
    if (!a) return null;

    return {
      id: a.alerta_id,
      mesa_id: a.mesa_id,
      sesion_id: a.sesion_id,
      tipo: a.tipo,
      prioridad: a.prioridad,
      estado: a.estado,
      creada_en: new Date(a.created_at), // ✅ Convertir a Date
      aceptada_en: a.accepted_at ? new Date(a.accepted_at) : null, // ✅ Convertir a Date
      resuelta_en: a.completed_at ? new Date(a.completed_at) : null, // ✅ Convertir a Date
      mozo_asignado: a.mozo_asignado,
      zona_asignada: a.zona_asignada,
      reasignaciones: a.reasignaciones || 0,
      historial_mozos: JSON.parse(a.historial_mozos || '[]'),
      modulo_id: a.modulo_id,
      modulo_nombre: a.modulo_nombre,
      modulo_icono: a.modulo_icono,
      modulo_color: a.modulo_color,
      monto: a.monto,
      mesa_numero: a.mesa_numero
    };
  },

  // Obtener alertas de un mozo específico
  obtenerPorMozo: (mozo_id, soloActivas = true) => {
    let query = `
      SELECT a.*, m.numero as mesa_numero
      FROM alertas a
      LEFT JOIN mesas m ON a.mesa_id = m.mesa_id
      WHERE a.mozo_asignado = ?
    `;

    if (soloActivas) {
      query += ` AND a.estado IN ('pendiente', 'en_atencion', 'aceptada')`;
    }

    query += ` ORDER BY a.created_at ASC`;

    const stmt = db.prepare(query);
    const alertas = stmt.all(mozo_id);

    return alertas.map(a => ({
      id: a.alerta_id,
      mesa_id: a.mesa_id,
      sesion_id: a.sesion_id,
      tipo: a.tipo,
      prioridad: a.prioridad,
      estado: a.estado,
      creada_en: new Date(a.created_at), // ✅ Convertir a Date
      aceptada_en: a.accepted_at ? new Date(a.accepted_at) : null, // ✅ Convertir a Date
      resuelta_en: a.completed_at ? new Date(a.completed_at) : null, // ✅ Convertir a Date
      mozo_asignado: a.mozo_asignado,
      reasignaciones: a.reasignaciones || 0,
      modulo_id: a.modulo_id,
      modulo_nombre: a.modulo_nombre,
      monto: a.monto,
      mesa_numero: a.mesa_numero
    }));
  },

  // Obtener alertas de una mesa
  obtenerPorMesa: (mesa_id, incluirCanceladas = false) => {
    let query = `
      SELECT * FROM alertas
      WHERE mesa_id = ?
    `;

    if (!incluirCanceladas) {
      query += ` AND estado != 'cancelada'`;
    }

    query += ` ORDER BY created_at DESC`;

    const stmt = db.prepare(query);
    const alertas = stmt.all(mesa_id);

    return alertas.map(a => ({
      id: a.alerta_id,
      mesa_id: a.mesa_id,
      sesion_id: a.sesion_id,
      tipo: a.tipo,
      prioridad: a.prioridad,
      estado: a.estado,
      creada_en: new Date(a.created_at), // ✅ Convertir a Date
      aceptada_en: a.accepted_at ? new Date(a.accepted_at) : null, // ✅ Convertir a Date
      resuelta_en: a.completed_at ? new Date(a.completed_at) : null, // ✅ Convertir a Date
      mozo_asignado: a.mozo_asignado,
      reasignaciones: a.reasignaciones || 0,
      modulo_id: a.modulo_id,
      modulo_nombre: a.modulo_nombre,
      monto: a.monto
    }));
  },

  // Actualizar alerta
  actualizar: (alerta_id, datos) => {
    const campos = [];
    const valores = [];

    if (datos.estado !== undefined) {
      campos.push('estado = ?');
      valores.push(datos.estado);

      // Auto-actualizar timestamps según estado
      if (datos.estado === 'aceptada' && datos.aceptada_en === undefined) {
        campos.push("accepted_at = datetime('now')");
      }
      if (datos.estado === 'atendida' && datos.resuelta_en === undefined) {
        campos.push("completed_at = datetime('now')");
      }
    }

    if (datos.mozo_asignado !== undefined) {
      campos.push('mozo_asignado = ?');
      valores.push(datos.mozo_asignado);
    }

    if (datos.aceptada_en !== undefined) {
      campos.push('accepted_at = ?');
      // ✅ Convertir Date a string ISO si es necesario
      valores.push(datos.aceptada_en ? 
        (datos.aceptada_en instanceof Date ? datos.aceptada_en.toISOString() : datos.aceptada_en) 
        : null
      );
    }

    if (datos.resuelta_en !== undefined) {
      campos.push('completed_at = ?');
      // ✅ Convertir Date a string ISO si es necesario
      valores.push(datos.resuelta_en ? 
        (datos.resuelta_en instanceof Date ? datos.resuelta_en.toISOString() : datos.resuelta_en) 
        : null
      );
    }

    if (datos.reasignaciones !== undefined) {
      campos.push('reasignaciones = ?');
      valores.push(datos.reasignaciones);
    }

    if (datos.historial_mozos !== undefined) {
      campos.push('historial_mozos = ?');
      valores.push(JSON.stringify(datos.historial_mozos));
    }

    if (datos.notas !== undefined) {
      campos.push('notas = ?');
      valores.push(datos.notas);
    }

    if (campos.length === 0) return;

    valores.push(alerta_id);

    const stmt = db.prepare(`
      UPDATE alertas SET ${campos.join(', ')} WHERE alerta_id = ?
    `);

    return stmt.run(...valores);
  },

  // Eliminar alerta
  eliminar: (alerta_id) => {
    const stmt = db.prepare('DELETE FROM alertas WHERE alerta_id = ?');
    return stmt.run(alerta_id);
  },

  // Buscar alerta reciente en una mesa (para evitar duplicados)
  obtenerRecientePorMesa: (mesa_id, minutosAtras = 5) => {
    const stmt = db.prepare(`
      SELECT * FROM alertas
      WHERE mesa_id = ?
        AND estado NOT IN ('cancelada', 'atendida')
        AND datetime(created_at) > datetime('now', '-${minutosAtras} minutes')
      ORDER BY created_at DESC
      LIMIT 1
    `);

    const a = stmt.get(mesa_id);
    if (!a) return null;

    return {
      id: a.alerta_id,
      mesa_id: a.mesa_id,
      sesion_id: a.sesion_id,
      tipo: a.tipo,
      estado: a.estado,
      creada_en: new Date(a.created_at), // ✅ Convertir a Date
      mozo_asignado: a.mozo_asignado
    };
  },

  // Obtener alertas por sesión
  obtenerPorSesion: (sesion_id) => {
    const stmt = db.prepare(`
      SELECT * FROM alertas
      WHERE sesion_id = ?
      ORDER BY created_at DESC
    `);
    return stmt.all(sesion_id);
  }
};

// =======================================================
// FUNCIONES DE MOZOS
// =======================================================

const mozos = {
  // Crear mozo
  crear: (mozo_id, nombre, zona_id) => {
    const stmt = db.prepare(`
      INSERT INTO mozos (mozo_id, nombre, zona_id)
      VALUES (?, ?, ?)
    `);
    const result = stmt.run(mozo_id, nombre, zona_id);
    return { 
      id: result.lastInsertRowid, 
      mozo_id,
      nombre, 
      zona_id, 
      estado: 'disponible', 
      activo: true,
      alertas_activas: 0,
      mesas_asignadas: [],
      reasignaciones_realizadas: 0
    };
  },

  // Obtener todos los mozos
  obtenerTodos: () => {
    const stmt = db.prepare(`
      SELECT m.*, z.nombre as zona_nombre
      FROM mozos m
      LEFT JOIN zonas z ON m.zona_id = z.id
      ORDER BY m.nombre
    `);
    return stmt.all();
  },

  // Obtener mozo por ID
  obtenerPorId: (mozo_id) => {
    const stmt = db.prepare(`
      SELECT m.*, z.nombre as zona_nombre
      FROM mozos m
      LEFT JOIN zonas z ON m.zona_id = z.id
      WHERE m.mozo_id = ?
    `);
    return stmt.get(mozo_id);
  },

  // Actualizar mozo
  actualizar: (mozo_id, datos) => {
    const campos = [];
    const valores = [];

    if (datos.nombre !== undefined) {
      campos.push('nombre = ?');
      valores.push(datos.nombre);
    }
    if (datos.zona_id !== undefined) {
      campos.push('zona_id = ?');
      valores.push(datos.zona_id);
    }
    if (datos.estado !== undefined) {
      campos.push('estado = ?');
      valores.push(datos.estado);
    }
    if (datos.activo !== undefined) {
      campos.push('activo = ?');
      valores.push(datos.activo ? 1 : 0);
    }
    if (datos.alertas_activas !== undefined) {
      campos.push('alertas_activas = ?');
      valores.push(datos.alertas_activas);
    }
    if (datos.mesas_asignadas !== undefined) {
      campos.push('mesas_asignadas = ?');
      valores.push(JSON.stringify(datos.mesas_asignadas));
    }
    if (datos.reasignaciones_realizadas !== undefined) {
      campos.push('reasignaciones_realizadas = ?');
      valores.push(datos.reasignaciones_realizadas);
    }

    if (campos.length === 0) return;

    valores.push(mozo_id);

    const stmt = db.prepare(`
      UPDATE mozos SET ${campos.join(', ')} WHERE mozo_id = ?
    `);
    return stmt.run(...valores);
  },

  // Eliminar mozo
  eliminar: (mozo_id) => {
    const stmt = db.prepare('DELETE FROM mozos WHERE mozo_id = ?');
    return stmt.run(mozo_id);
  }
};

// =======================================================
// FUNCIONES DE MÓDULOS
// =======================================================

const modulos = {
  // Crear módulo
  crear: (id, nombre, icono, tipo, color, orden = 0, descripcion = '') => {
    const stmt = db.prepare(`
      INSERT INTO modulos (id, nombre, icono, tipo, color, orden, descripcion)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(id, nombre, icono, tipo, color, orden, descripcion);
    return { id, nombre, icono, tipo, color, activo: true, orden, descripcion };
  },

  // Obtener todos los módulos
  obtenerTodos: () => {
    const stmt = db.prepare('SELECT * FROM modulos ORDER BY orden, nombre');
    return stmt.all().map(m => ({
      ...m,
      activo: m.activo === 1
    }));
  },

  // Obtener módulo por ID
  obtenerPorId: (id) => {
    const stmt = db.prepare('SELECT * FROM modulos WHERE id = ?');
    const modulo = stmt.get(id);
    if (modulo) {
      modulo.activo = modulo.activo === 1;
    }
    return modulo;
  },

  // Actualizar módulo
  actualizar: (id, datos) => {
    const campos = [];
    const valores = [];

    if (datos.nombre !== undefined) {
      campos.push('nombre = ?');
      valores.push(datos.nombre);
    }
    if (datos.icono !== undefined) {
      campos.push('icono = ?');
      valores.push(datos.icono);
    }
    if (datos.color !== undefined) {
      campos.push('color = ?');
      valores.push(datos.color);
    }
    if (datos.activo !== undefined) {
      campos.push('activo = ?');
      valores.push(datos.activo ? 1 : 0);
    }
    if (datos.orden !== undefined) {
      campos.push('orden = ?');
      valores.push(datos.orden);
    }
    if (datos.descripcion !== undefined) {
      campos.push('descripcion = ?');
      valores.push(datos.descripcion);
    }

    if (campos.length === 0) return modulos.obtenerPorId(id);

    valores.push(id);

    try {
      const stmt = db.prepare(`
        UPDATE modulos SET ${campos.join(', ')} WHERE id = ?
      `);
      stmt.run(...valores);

      // ✅ Devolver módulo actualizado (con activo convertido a booleano)
      return modulos.obtenerPorId(id);
    } catch (error) {
      console.error('❌ Error al actualizar módulo:', error);
      throw error;
    }
  },

  // Eliminar módulo
  eliminar: (id) => {
    const stmt = db.prepare('DELETE FROM modulos WHERE id = ?');
    return stmt.run(id);
  },

  // Inicializar módulos por defecto (seed)
  inicializarModulosDefault: () => {
    const count = db.prepare('SELECT COUNT(*) as count FROM modulos').get();

    if (count.count === 0) {
      console.log('📦 Inicializando módulos por defecto...');

      const modulosDefault = [
        { id: 'cocina', nombre: 'Cocina', icono: '👨‍🍳', tipo: 'cocina', color: '#ef4444', orden: 1, descripcion: 'Preparación de platos' },
        { id: 'bar', nombre: 'Bar', icono: '🍹', tipo: 'bar', color: '#f59e0b', orden: 2, descripcion: 'Preparación de bebidas' },
        { id: 'caja', nombre: 'Caja', icono: '💵', tipo: 'caja', color: '#10b981', orden: 3, descripcion: 'Gestión de pagos y cuentas' },
        { id: 'anfitrion', nombre: 'Anfitrión', icono: '🎩', tipo: 'anfitrion', color: '#6366f1', orden: 4, descripcion: 'Gestión de mesas y recepción' }
      ];

      modulosDefault.forEach(m => {
        modulos.crear(m.id, m.nombre, m.icono, m.tipo, m.color, m.orden, m.descripcion);
      });

      console.log('✅ Módulos por defecto creados');
    }
  }
};

// =======================================================
// FUNCIONES DE ENCUESTAS
// =======================================================

const encuestas = {
  // Crear encuesta
  crear: (encuesta_id, mesa_id, sesion_id, calificacion_atencion, calificacion_platos, comentarios) => {
    const stmt = db.prepare(`
      INSERT INTO encuestas (encuesta_id, mesa_id, sesion_id, calificacion_atencion, calificacion_platos, comentarios)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(encuesta_id, mesa_id, sesion_id, calificacion_atencion, calificacion_platos, comentarios);
    return {
      id: encuesta_id,
      mesa_id,
      sesion_id,
      calificacion_atencion,
      calificacion_platos,
      comentarios,
      creada_en: new Date()
    };
  },

  // Obtener todas las encuestas
  obtenerTodas: () => {
    const stmt = db.prepare(`
      SELECT * FROM encuestas ORDER BY created_at DESC
    `);
    return stmt.all().map(e => ({
      id: e.encuesta_id,
      mesa_id: e.mesa_id,
      sesion_id: e.sesion_id,
      calificacion_atencion: e.calificacion_atencion,
      calificacion_platos: e.calificacion_platos,
      comentarios: e.comentarios,
      creada_en: new Date(e.created_at)
    }));
  },

  // Obtener encuestas de hoy
  obtenerHoy: () => {
    const stmt = db.prepare(`
      SELECT * FROM encuestas 
      WHERE DATE(created_at) = DATE('now', 'localtime')
      ORDER BY created_at DESC
    `);
    return stmt.all().map(e => ({
      id: e.encuesta_id,
      mesa_id: e.mesa_id,
      sesion_id: e.sesion_id,
      calificacion_atencion: e.calificacion_atencion,
      calificacion_platos: e.calificacion_platos,
      comentarios: e.comentarios,
      creada_en: new Date(e.created_at)
    }));
  },

  // Obtener promedios de satisfacción
  obtenerPromedios: () => {
    const stmt = db.prepare(`
      SELECT 
        COALESCE(AVG(calificacion_atencion), 0) as promedio_atencion,
        COALESCE(AVG(calificacion_platos), 0) as promedio_platos,
        COUNT(*) as total
      FROM encuestas
    `);
    const result = stmt.get();
    return {
      satisfaccion_atencion: parseFloat(result.promedio_atencion.toFixed(2)),
      satisfaccion_platos: parseFloat(result.promedio_platos.toFixed(2)),
      total_encuestas: result.total
    };
  },

  // Obtener cantidad de encuestas de hoy
  contarHoy: () => {
    const stmt = db.prepare(`
      SELECT COUNT(*) as count FROM encuestas 
      WHERE DATE(created_at) = DATE('now', 'localtime')
    `);
    return stmt.get().count;
  }
};

// =======================================================
// EXPORTAR
// =======================================================

module.exports = {
  db,
  initDatabase,
  zonas,
  mesas,
  sesiones,
  alertas,
  mozos,
  modulos,
  encuestas
};