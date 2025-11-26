// =======================================================
// ATENDO WEBSOCKET CLIENT - Librería compartida
// =======================================================
// Incluir en todos los HTML: <script src="atendo-ws.js"></script>

class AtendoWebSocket {
  constructor(apiUrl) {
    this.apiUrl = apiUrl.replace('http', 'ws').replace('/api', '');
    this.socket = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 5;
    this.reconnectDelay = 2000;
    this.eventHandlers = new Map();
    this.connected = false;
  }

  // Conectar al servidor WebSocket
  connect() {
    try {
      console.log('🔌 Conectando a WebSocket...', this.apiUrl);

      this.socket = io(this.apiUrl, {
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionDelay: this.reconnectDelay,
        reconnectionAttempts: this.maxReconnectAttempts
      });

      this.setupEventListeners();

    } catch (error) {
      console.error('❌ Error al conectar WebSocket:', error);
      this.handleReconnect();
    }
  }

  // Configurar listeners de conexión
  setupEventListeners() {
    this.socket.on('connect', () => {
      console.log('✅ WebSocket conectado');
      this.connected = true;
      this.reconnectAttempts = 0;

      // Ejecutar callback de conexión si existe
      if (this.eventHandlers.has('connected')) {
        this.eventHandlers.get('connected')();
      }
    });

    this.socket.on('disconnect', (reason) => {
      console.log('❌ WebSocket desconectado:', reason);
      this.connected = false;

      // Ejecutar callback de desconexión si existe
      if (this.eventHandlers.has('disconnected')) {
        this.eventHandlers.get('disconnected')(reason);
      }

      // Intentar reconectar si fue inesperado
      if (reason === 'io server disconnect') {
        this.socket.connect();
      }
    });

    this.socket.on('connect_error', (error) => {
      console.error('❌ Error de conexión WebSocket:', error);
      this.handleReconnect();
    });
  }

  // Manejar reconexión
  handleReconnect() {
    if (this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts++;
      console.log(`🔄 Reintentando conexión (${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);

      setTimeout(() => {
        if (!this.connected) {
          this.connect();
        }
      }, this.reconnectDelay * this.reconnectAttempts);
    } else {
      console.error('❌ No se pudo conectar después de varios intentos');

      // Ejecutar callback de fallo si existe
      if (this.eventHandlers.has('connection_failed')) {
        this.eventHandlers.get('connection_failed')();
      }
    }
  }

  // Registrar handler de evento
  on(event, handler) {
    this.eventHandlers.set(event, handler);

    // Si no es un evento interno, agregarlo al socket
    if (!['connected', 'disconnected', 'connection_failed'].includes(event)) {
      if (this.socket) {
        this.socket.on(event, handler);
      }
    }
  }

  // Emitir evento al servidor
  emit(event, data) {
    if (this.socket && this.connected) {
      this.socket.emit(event, data);
    } else {
      console.warn('⚠️ No se puede emitir, WebSocket no conectado');
    }
  }

  // Desconectar
  disconnect() {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
      this.connected = false;
    }
  }

  // Verificar si está conectado
  isConnected() {
    return this.connected;
  }
}

// =======================================================
// CLASE ESPECÍFICA PARA CLIENTE (COMENSAL)
// =======================================================

class AtendoClienteWS extends AtendoWebSocket {
  constructor(apiUrl) {
    super(apiUrl);
    this.mesa_id = null;
    this.sesion_id = null;
  }

  // Registrar cliente
  registrarCliente(mesa_id, sesion_id) {
    this.mesa_id = mesa_id;
    this.sesion_id = sesion_id;

    console.log(`📤 Enviando registro de cliente:`, { mesa_id, sesion_id });
    this.emit('registrar_cliente', { mesa_id, sesion_id });
    console.log(`👤 Cliente registrado localmente - Mesa ${mesa_id}`);
  }

  // Escuchar actualizaciones de alertas
  escucharAlertas(callback) {
    this.on('alerta_creada', callback);
    this.on('alerta_actualizada', callback);
    this.on('alerta_atendida', (data) => {
      console.log('✅ Alerta atendida:', data);
      // Ocultar panel de estado
      if (callback) callback(null);
    });
    this.on('alerta_cancelada', (data) => {
      console.log('❌ Alerta cancelada:', data);
      if (callback) callback(null);
    });
  }
}

// =======================================================
// CLASE ESPECÍFICA PARA MOZO
// =======================================================

class AtendoMozoWS extends AtendoWebSocket {
  constructor(apiUrl) {
    super(apiUrl);
    this.mozo_id = null;
  }

  // Registrar mozo
  registrarMozo(mozo_id) {
    this.mozo_id = mozo_id;

    this.emit('registrar_mozo', { mozo_id });
    console.log(`👨‍💼 Mozo registrado - ${mozo_id}`);
  }

  // Escuchar nuevas alertas
  escucharAlertas(callback) {
    this.on('nueva_alerta', (alerta) => {
      console.log('🔔 Nueva alerta recibida:', alerta);
      callback(alerta);
    });

    this.on('alerta_actualizada', (alerta) => {
      console.log('🔄 Alerta actualizada:', alerta);
      callback(alerta);
    });

    this.on('alerta_reasignada', (data) => {
      console.log('🔄 Alerta reasignada:', data);
      callback(null); // Remover alerta de la vista
    });

    this.on('alerta_cancelada', (data) => {
      console.log('❌ Alerta cancelada:', data);
      callback(null); // Remover alerta de la vista
    });
  }

  // Escuchar actualizaciones de mesas asignadas
  escucharMesas(callback) {
    this.on('mesas_actualizadas', callback);
  }
}

// =======================================================
// CLASE ESPECÍFICA PARA MÓDULO (COCINA/BAR)
// =======================================================

class AtendoModuloWS extends AtendoWebSocket {
  constructor(apiUrl) {
    super(apiUrl);
    this.modulo_id = null;
  }

  // Registrar módulo
  registrarModulo(modulo_id) {
    this.modulo_id = modulo_id;

    this.emit('registrar_modulo', { modulo_id });
    console.log(`📦 Módulo registrado - ${modulo_id}`);
  }

  // Escuchar actualizaciones de mesas
  escucharMesas(callback) {
    this.on('mesas_actualizadas', callback);
  }
}

// =======================================================
// CLASE ESPECÍFICA PARA ADMIN
// =======================================================

class AtendoAdminWS extends AtendoWebSocket {
  constructor(apiUrl) {
    super(apiUrl);
  }

  // Registrar admin
  registrarAdmin() {
    this.emit('registrar_admin', {});
    console.log(`👔 Admin registrado`);
  }

  // Escuchar todos los eventos
  escucharTodo(callbacks) {
    this.on('alerta_creada', callbacks.onAlerta || (() => {}));
    this.on('alerta_actualizada', callbacks.onAlerta || (() => {}));
    this.on('alerta_reasignada', callbacks.onAlerta || (() => {}));
    this.on('zona_creada', callbacks.onZona || (() => {}));
    this.on('zona_actualizada', callbacks.onZona || (() => {}));
    this.on('mesa_creada', callbacks.onMesa || (() => {}));
    this.on('mesa_actualizada', callbacks.onMesa || (() => {}));
    this.on('mozo_creado', callbacks.onMozo || (() => {}));
    this.on('mozo_actualizado', callbacks.onMozo || (() => {}));
    this.on('sesion_creada', callbacks.onSesion || (() => {}));
    this.on('encuesta_nueva', callbacks.onEncuesta || (() => {}));
  }
}

// =======================================================
// FALLBACK A POLLING (si WebSocket falla)
// =======================================================

class AtendoPollingFallback {
  constructor(apiUrl, endpoint, intervalo = 5000) {
    this.apiUrl = apiUrl;
    this.endpoint = endpoint;
    this.intervalo = intervalo;
    this.intervalId = null;
    this.ultimosDatos = null;
  }

  iniciar(callback) {
    console.log('📡 Iniciando fallback a polling...');

    this.intervalId = setInterval(async () => {
      try {
        const response = await fetch(`${this.apiUrl}${this.endpoint}`);
        const datos = await response.json();

        // Solo llamar callback si hay cambios
        if (JSON.stringify(datos) !== JSON.stringify(this.ultimosDatos)) {
          this.ultimosDatos = datos;
          callback(datos);
        }
      } catch (error) {
        console.error('❌ Error en polling:', error);
      }
    }, this.intervalo);
  }

  detener() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('🛑 Polling detenido');
    }
  }
}

// =======================================================
// EXPORTAR (si usas módulos)
// =======================================================

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    AtendoClienteWS,
    AtendoMozoWS,
    AtendoModuloWS,
    AtendoAdminWS,
    AtendoPollingFallback
  };
}