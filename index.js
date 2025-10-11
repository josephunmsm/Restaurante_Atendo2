const express = require("express");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static("public"));

const state = {
  mesas: [
    {
      id: "mesa-1",
      codigo: "M001",
      numero: 1,
      capacidad: 4,
      zona: "Principal",
      estado: "disponible",
    },
    {
      id: "mesa-2",
      codigo: "M002",
      numero: 2,
      capacidad: 2,
      zona: "Principal",
      estado: "disponible",
    },
    {
      id: "mesa-3",
      codigo: "M003",
      numero: 3,
      capacidad: 6,
      zona: "Principal",
      estado: "disponible",
    },
    {
      id: "mesa-4",
      codigo: "M004",
      numero: 4,
      capacidad: 4,
      zona: "VIP",
      estado: "disponible",
    },
  ],
  mozos: [
    {
      id: "mozo-1",
      nombre: "Juan",
      estado: "disponible",
      mesa_actual: null,
      alertas_activas: 0,
      cola: [],
    },
    {
      id: "mozo-2",
      nombre: "María",
      estado: "disponible",
      mesa_actual: null,
      alertas_activas: 0,
      cola: [],
    },
    {
      id: "mozo-3",
      nombre: "Carlos",
      estado: "disponible",
      mesa_actual: null,
      alertas_activas: 0,
      cola: [],
    },
  ],
  alertas: [],
  encuestas: [],
};

app.get("/api/mesa/:codigo", (req, res) => {
  const mesa = state.mesas.find(
    (m) => m.codigo === req.params.codigo.toUpperCase(),
  );
  if (!mesa) return res.status(404).json({ error: "Mesa no encontrada" });
  res.json({
    mesa_id: mesa.id,
    numero: mesa.numero,
    codigo: mesa.codigo,
    zona: mesa.zona,
    timestamp: new Date(),
  });
});

app.post("/api/alertas", (req, res) => {
  const { mesa_id, tipo, prioridad = "normal" } = req.body;
  if (!mesa_id || !tipo) return res.status(400).json({ error: "Faltan datos" });

  const alerta = {
    id: uuidv4(),
    mesa_id,
    tipo,
    prioridad,
    estado: "pendiente",
    creada_en: new Date(),
    aceptada_en: null,
    resuelta_en: null,
    mozo_asignado: null,
  };

  state.alertas.push(alerta);
  const mozo = state.mozos.reduce((prev, curr) =>
    curr.alertas_activas < prev.alertas_activas ? curr : prev,
  );

  if (mozo && mozo.estado === "disponible") {
    alerta.mozo_asignado = mozo.id;
    alerta.estado = "en_atencion";
    mozo.alertas_activas += 1;
  }

  res.status(201).json(alerta);
});

app.get("/api/alertas", (req, res) => {
  let filtradas = state.alertas;
  if (req.query.mozo_id)
    filtradas = filtradas.filter((a) => a.mozo_asignado === req.query.mozo_id);
  if (req.query.estado)
    filtradas = filtradas.filter((a) => a.estado === req.query.estado);
  res.json(filtradas);
});

app.put("/api/alertas/:id/aceptar", (req, res) => {
  const alerta = state.alertas.find((a) => a.id === req.params.id);
  if (!alerta) return res.status(404).json({ error: "Alerta no encontrada" });
  alerta.aceptada_en = new Date();
  alerta.estado = "aceptada";
  res.json(alerta);
});

app.put("/api/alertas/:id/atendido", (req, res) => {
  const alerta = state.alertas.find((a) => a.id === req.params.id);
  if (!alerta) return res.status(404).json({ error: "Alerta no encontrada" });
  alerta.resuelta_en = new Date();
  alerta.estado = "atendida";
  if (alerta.mozo_asignado) {
    const mozo = state.mozos.find((m) => m.id === alerta.mozo_asignado);
    if (mozo) mozo.alertas_activas = Math.max(0, mozo.alertas_activas - 1);
  }
  res.json(alerta);
});

app.post("/api/encuestas", (req, res) => {
  const encuesta = {
    id: uuidv4(),
    mesa_id: req.body.mesa_id,
    calificacion_atencion: req.body.calificacion_atencion,
    calificacion_platos: req.body.calificacion_platos,
    comentarios: req.body.comentarios,
    creada_en: new Date(),
  };
  state.encuestas.push(encuesta);
  res.status(201).json(encuesta);
});

app.get("/api/mozos", (req, res) => {
  res.json(state.mozos);
});

app.get("/api/metricas", (req, res) => {
  const totalAlertas = state.alertas.length;
  const alertasAtendidas = state.alertas.filter(
    (a) => a.estado === "atendida",
  ).length;
  const alertasPendientes = state.alertas.filter(
    (a) => a.estado === "pendiente",
  ).length;
  const tiemposRespuesta = state.alertas
    .filter((a) => a.aceptada_en && a.creada_en)
    .map((a) => (new Date(a.aceptada_en) - new Date(a.creada_en)) / 1000);
  const tiempoPromedio =
    tiemposRespuesta.length > 0
      ? (
          tiemposRespuesta.reduce((a, b) => a + b) / tiemposRespuesta.length
        ).toFixed(2)
      : 0;
  const satisfaccionPromedio =
    state.encuestas.length > 0
      ? (
          state.encuestas.reduce(
            (sum, e) =>
              sum + (e.calificacion_atencion + e.calificacion_platos) / 2,
            0,
          ) / state.encuestas.length
        ).toFixed(2)
      : 0;

  res.json({
    total_alertas: totalAlertas,
    alertas_atendidas: alertasAtendidas,
    alertas_pendientes: alertasPendientes,
    tiempo_promedio_respuesta_seg: tiempoPromedio,
    satisfaccion_promedio: satisfaccionPromedio,
    total_encuestas: state.encuestas.length,
    mozos_activos: state.mozos.filter((m) => m.estado === "disponible").length,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Servidor Atendo corriendo en puerto ${PORT}`);
});