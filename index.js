const admin = require("firebase-admin"); 
const serviceAccount = require("./serviceAccountKey.json");
const moment = require("moment-timezone");
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const { LightstreamerClient, Subscription } = require("lightstreamer-client");


admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const app = express();
app.use(cors());
const PORT = process.env.PORT || 3000;

// 🔑 Credenciales IG Demo
const API_KEY = "9ffdde41a65f6d9045081ecbb74176b6f2f7266d";
const DEMO_USER = "Gabodemo";
const DEMO_PASSWORD = "Gabo9569";

// 🔹 Estados globales
let latestData = {};    // { epic: { campos: valores } }
let orbData = {};       // { epic: { velas: [...] } }
let subscriptions = {}; // { epic: subscription }
let globalClient = null;
let sessionTokens = null;

// --- Login IG Demo ---
async function loginIGDemo() {
  const response = await axios.post(
    "https://demo-api.ig.com/gateway/deal/session",
    { identifier: DEMO_USER, password: DEMO_PASSWORD },
    {
      headers: {
        "X-IG-API-KEY": API_KEY,
        "Content-Type": "application/json",
        "Version": "2",
      },
    }
  );

  const CST = response.headers["cst"];
  const XST = response.headers["x-security-token"];
  const ACCOUNT_ID = response.data.currentAccountId;
  const LIGHTSTREAMER_ENDPOINT = response.data.lightstreamerEndpoint;

  return { CST, XST, ACCOUNT_ID, LIGHTSTREAMER_ENDPOINT };
}


// --- Iniciar Lightstreamer ---
async function startLightstreamer() {
  const { CST, XST, ACCOUNT_ID, LIGHTSTREAMER_ENDPOINT } = await loginIGDemo();
  const client = new LightstreamerClient(LIGHTSTREAMER_ENDPOINT);
  client.connectionDetails.setUser(ACCOUNT_ID);
  client.connectionDetails.setPassword(`CST-${CST}|XST-${XST}`);

  client.addListener({
    onStatusChange: (status) => console.log("🔌 Estado LS:", status)
  });

  client.connect();
  globalClient = client;
}

// --- Calcular velas de 5 minutos ---
function calcularVelas5Min(velas1Min) {
  const velas5Min = [];
  for (let i = 0; i < velas1Min.length; i += 5) {
    const slice = velas1Min.slice(i, i + 5);
    const open = slice[0].open;
    const close = slice[slice.length - 1].close;
    const high = Math.max(...slice.map(v => v.high));
    const low = Math.min(...slice.map(v => v.low));
    velas5Min.push({ open, high, low, close });
  }
  return velas5Min;
}

// --- Determinar vela de más cuerpo ---
function velaMasCuerpo(velas) {
  let maxCuerpo = 0;
  let velaMayor = null;
  for (const v of velas) {
    const cuerpo = Math.abs(v.close - v.open);
    if (cuerpo > maxCuerpo) {
      maxCuerpo = cuerpo;
      velaMayor = v;
    }
  }
  return velaMayor;
}

// --- Cerrar ORB y guardar en Firestore ---
async function cerrarORB(epic) {
  if (!orbData[epic] || !orbData[epic].velas || orbData[epic].velas.length === 0) return;

  const velas5Min = calcularVelas5Min(orbData[epic].velas);
  const principal = velaMasCuerpo(velas5Min);
  const orb = { resistencia: principal.high, soporte: principal.low };

  await db.collection("rangos_orb")
    .doc(epic)
    .set({ orb, velas5Min, principal, timestamp: new Date().toISOString() }, { merge: true });

  console.log(`✅ ORB finalizado para ${epic} |`, orb);
  delete orbData[epic];
}



// --- Desuscribirse de epics después del ORB ---
function unsubscribeAfterORB(client) {
  const nowNY = moment().tz("America/New_York");
  const end = nowNY.clone().hour(9).minute(45);

  if (nowNY.isSameOrAfter(end)) {
    for (const epic in subscriptions) {
      client.unsubscribe(subscriptions[epic]);
      delete subscriptions[epic];
      delete latestData[epic];
      delete orbData[epic];
      console.log(`⏹️ Desuscrito de ${epic} tras finalizar ORB`);
    }
  }
}



// --- Suscribirse a epics en tiempo real ---
async function suscribirseRealtime(epics) {
  if (!globalClient) await startLightstreamer();

  for (const epic of epics) {
    if (subscriptions[epic]) continue;

    const itemName = `CHART:${epic}:1MINUTE`;
    const subscription = new Subscription("MERGE", [itemName], [
      "UTM", "OFR_OPEN", "OFR_HIGH", "OFR_LOW", "OFR_CLOSE", "CONS_END"
    ]);

    subscription.addListener({
      onItemUpdate: async (update) => {
        latestData[epic] = {
          open: parseFloat(update.getValue("OFR_OPEN")),
          high: parseFloat(update.getValue("OFR_HIGH")),
          low: parseFloat(update.getValue("OFR_LOW")),
          close: parseFloat(update.getValue("OFR_CLOSE")),
          timestamp: update.getValue("UTM"),
          ended: update.getValue("CONS_END")
        };

        // ⚠️ Solo guardar datos en el rango ORB (9:30–9:45 NY)
        const nowNY = moment().tz("America/New_York");
        const velaTime = moment(parseInt(latestData[epic].timestamp));
        const start = nowNY.clone().hour(9).minute(30);
        const end = nowNY.clone().hour(9).minute(45);

        if (velaTime.isBetween(start, end)) {
          // Guardar cada tick/vela en historial con ID único (timestamp)
          await db.collection("datoslive")
            .doc(epic)
            .collection("ticks")
            .doc(latestData[epic].timestamp.toString())
            .set(latestData[epic]);

          if (!orbData[epic]) orbData[epic] = { velas: [] };
          orbData[epic].velas.push(latestData[epic]);
        }

        // Cerrar ORB y cortar suscripción justo al terminar 9:45
        if (nowNY.hour() === 9 && nowNY.minute() === 45 && latestData[epic].ended === "1") {
          await cerrarORB(epic);
          unsubscribeAfterORB(globalClient);
        }
      },
      onSubscriptionError: (code, message) =>
        console.error(`❌ Error subs ${epic}: ${code} | ${message}`)
    });

    globalClient.subscribe(subscription);
    subscriptions[epic] = subscription;
    console.log(`🔹 Subscribed to ${epic} (1MIN CHART)`);
  }
}



// --- Endpoint para iniciar streaming ---
app.get("/start_stream", async (req, res) => {
  const epicsParam = req.query.epics;
  if (!epicsParam) return res.status(400).json({ message: "Falta 'epics'" });

  const epics = Array.from(new Set(epicsParam.split(",").map(e => e.trim())));
  await suscribirseRealtime(epics);

  res.json({ status: "ok", subscribed: epics });
});






// --- Analizar rompimiento ORB con velas 15min posteriores ---
app.get("/analizar_orb", async (req, res) => {
  const epicsParam = req.query.epic;
  if (!epicsParam) return res.status(400).json({ message: "Falta 'epic'" });

  const epics = epicsParam.split(",").map(e => e.trim());
  let resultados = [];

  for (const epic of epics) {
    try {
      const docRef = db.collection("rangos_orb").doc(epic);
      const doc = await docRef.get();
      if (!doc.exists) {
        resultados.push({ epic, error: "No hay datos ORB para " + epic });
        continue;
      }

      const data = doc.data();
      const velas5Min = data.velas5Min || [];
      if (velas5Min.length < 3) {
        resultados.push({ epic, error: "No hay suficientes velas de 5 minutos para calcular ORB" });
        continue;
      }

      const primeras3 = velas5Min.slice(0, 3);
      const vela15Min = {
        open: primeras3[0].open,
        close: primeras3[2].close,
        high: Math.max(...primeras3.map(v => v.high)),
        low: Math.min(...primeras3.map(v => v.low)),
        timestamp: primeras3[0].timestamp || null
      };

      const orb = {
        resistencia: vela15Min.high,
        soporte: vela15Min.low
      };

      const velasPosteriores = velas5Min.slice(3);
      let resultado = { epic, orb, velas: [], rompimiento: null };

      const margen = (orb.resistencia - orb.soporte) * 0.05; // 5% de margen

      for (let i = 0; i < velasPosteriores.length; i++) {
        const vela = velasPosteriores[i];
        let estado = "DENTRO_RANGO";
        const cuerpo = Math.abs(vela.close - vela.open);

        const esAlcista = vela.close > vela.open;
        const esBajista = vela.close < vela.open;

        if (vela.close > orb.resistencia + margen && cuerpo > 0 && esAlcista) {
          estado = "ALCISTA";
        } else if (vela.close < orb.soporte - margen && cuerpo > 0 && esBajista) {
          estado = "BAJISTA";
        }

        resultado.velas.push({ index: i, vela, estado });

        if (!resultado.rompimiento && (estado === "ALCISTA" || estado === "BAJISTA")) {
          resultado.rompimiento = { tipo: estado, vela, index: i };
          await docRef.update({ rompimiento: resultado.rompimiento });
        }
      }

      // Evaluar tendencia final en las últimas 10 velas
      const ultimasVelas = resultado.velas.slice(-10);
      const conteo = { ALCISTA: 0, BAJISTA: 0 };

      for (const v of ultimasVelas) {
        if (v.estado === "ALCISTA") conteo.ALCISTA++;
        if (v.estado === "BAJISTA") conteo.BAJISTA++;
      }

      if (conteo.ALCISTA > conteo.BAJISTA && conteo.ALCISTA >= 5) {
        resultado.tendenciaFinal = "ALCISTA";
      } else if (conteo.BAJISTA > conteo.ALCISTA && conteo.BAJISTA >= 5) {
        resultado.tendenciaFinal = "BAJISTA";
      } else {
        resultado.tendenciaFinal = "DENTRO_RANGO";
      }

      resultados.push(resultado);

    } catch (err) {
      resultados.push({ epic, error: err.message });
    }
  }

  res.json(resultados);
});

// --- Calcular operación ORB ---
app.get("/calcular_operacion", async (req, res) => {
  const epic = req.query.epic;
  const riesgo = parseFloat(req.query.riesgo) || 0.05; // 5% por default
  const multipliers = req.query.multipliers
    ? req.query.multipliers.split(",").map(Number)
    : [1, 1.5, 2, 2.5, 3]; // TP dinámicos por default

  if (!epic) return res.status(400).json({ message: "Falta 'epic'" });

  try {
    // --- Login IG Demo ---
    const { CST, XST } = await loginIGDemo();

    // --- Capturar saldo disponible ---
    const cuentas = await CapturarSaldo(CST, XST);
    const balance = cuentas.disponible || 1000;

    // --- Obtener datos ORB desde Firestore (ya procesado por analizar_orb) ---
    const doc = await db.collection("rangos_orb").doc(epic).get();
    if (!doc.exists)
      return res.status(404).json({ message: "No hay datos ORB para " + epic });

    const data = doc.data();
    const rompimiento = data.rompimiento;

    // --- Si no hay rompimiento válido o se debe descartar, no hay operación ---
    if (!rompimiento || rompimiento.descartar) {
      return res.json({
        epic,
        activa: false,
        motivo: rompimiento ? rompimiento.motivo : "No hubo rompimiento válido"
      });
    }

    // --- Valor del pip dinámico ---
    let valueOfOnePip = 0.01;
    try {
      const marketResp = await axios.get(
        `https://demo-api.ig.com/gateway/deal/markets/${epic}`,
        { headers: { "X-IG-API-KEY": API_KEY, CST, "X-SECURITY-TOKEN": XST } }
      );
      if (marketResp.data.market && marketResp.data.market.valueOfOnePip) {
        valueOfOnePip = marketResp.data.market.valueOfOnePip;
      }
    } catch (err) {
      console.warn(`⚠️ No se pudo obtener valueOfOnePip para ${epic}, se usará default ${valueOfOnePip}`);
    }

    // --- Calcular distancia base para take profits ---
    const distancia = Math.abs(rompimiento.vela.close - rompimiento.stopLoss);

    // --- Generar TP dinámicos según multipliers ---
    const takeprofit = {};
    multipliers.forEach((m) => {
      takeprofit[`TP${m}`] =
        rompimiento.tipo === "ALCISTA"
          ? rompimiento.vela.close + distancia * m
          : rompimiento.vela.close - distancia * m;
    });

    // --- Calcular lotaje basado en riesgo y valor del pip ---
    const riesgoUSD = balance * riesgo;
    const lotaje = riesgoUSD / (distancia * valueOfOnePip);

    // --- Construir objeto de operación final ---
    const operacion = {
      epic,
      activa: true,
      tipo: rompimiento.tipo,
      entrada: rompimiento.vela.close,
      stopLoss: rompimiento.stopLoss,
      takeprofit,
      lotaje,
      riesgoUSD,
      valueOfOnePip,
      motivo: rompimiento.motivo
    };

    res.json(operacion);

  } catch (err) {
    console.error("❌ Error en calcular_operacion:", err.message);
    res.status(500).json({ message: "Error en calcular_operacion" });
  }
});





async function CapturarSaldo(CST, XST) {
  try {
    const response = await axios.get(
      "https://demo-api.ig.com/gateway/deal/accounts",
      {
        headers: {
          "X-IG-API-KEY": API_KEY,
          "CST": CST,
          "X-SECURITY-TOKEN": XST,
          "Content-Type": "application/json",
          "Version": "1",
        },
      }
    );

    // Extraer cuentas
    const cuentas = response.data.accounts.map(acc => ({
      id: acc.accountId,
      nombre: acc.accountName,
      tipo: acc.accountType,
      moneda: acc.currency,
      balance: acc.balance.balance,
      disponible: acc.balance.available,
      profitLoss: acc.balance.profitLoss,
    }));

    console.log("✅ Cuentas encontradas:", cuentas);
    return cuentas;

  } catch (err) {
    console.error("❌ Error obteniendo cuentas:", err.response?.data || err.message);
    return null;
  }
}

// 🔹 Obtener historial de precios de IG
async function getHistoricalPrices(epic, resolution, startDate, endDate, retries = 2) {
  try {
    const { CST, XST } = await loginIGDemo();
    const url = `https://demo-api.ig.com/gateway/deal/prices/${epic}/${resolution}`;
    const response = await axios.get(url, {
      params: { startdate: startDate, enddate: endDate },
      headers: {
        "X-IG-API-KEY": API_KEY,
        "CST": CST,
        "X-SECURITY-TOKEN": XST,
        Accept: "application/json"
      }
    });
    return response.data;
  } catch (error) {
    if (retries > 0 && error.response?.status === 500) {
      console.warn(`500 en ${epic}, reintentando...`);
      await new Promise(r => setTimeout(r, 500)); // esperar medio segundo
      return getHistoricalPrices(epic, resolution, startDate, endDate, retries - 1);
    }
    throw error;
  }
}

function convertirAMX(snapshotTime) {
  if (!snapshotTime) return null;
  // Convertir formato "2025:09:12-09:45:00" → "2025-09-12 09:45:00"
  const t = snapshotTime.replace(/^(\d{4}):(\d{2}):(\d{2})-(.*)$/, "$1-$2-$3 $4");
  const m = moment.tz(t, "YYYY-MM-DD HH:mm:ss", "America/New_York");
  if (!m.isValid()) return null;
  return m.clone().tz("America/Mexico_City").format("YYYY-MM-DD HH:mm:ss");
}


app.get("/datos_historicos", async (req, res) => {
  try {
    const epicsParam = req.query.epics;
    if (!epicsParam) {
      return res.status(400).json({ message: "Falta 'epics'" });
    }

    let resolution = req.query.resolution || "MINUTE_5";

    // 🔹 Fecha desde GET o actual en New York
    const fechaParam = req.query.fecha; // formato esperado YYYY:MM:DD
    const todayNY = moment().tz("America/New_York").format("YYYY:MM:DD");
    const fechaBase = fechaParam || todayNY;

    let startDate, endDate;

    if (fechaBase === todayNY) {
      // 📌 Fecha actual → usar rango de minutos (09:30 → 10:15)
      startDate = moment.tz(`${fechaBase}-09:30:00`, "YYYY:MM:DD-HH:mm:ss", "America/New_York")
                        .utc()
                        .format("YYYY:MM:DD-HH:mm:ss");
      endDate   = moment.tz(`${fechaBase}-11:45:00`, "YYYY:MM:DD-HH:mm:ss", "America/New_York")
                        .utc()
                        .format("YYYY:MM:DD-HH:mm:ss");
    } else {
      // 📌 Fecha histórica → usar DAY y rango completo hasta hoy
      resolution = "HOUR_2";
      startDate = moment.tz(`${fechaBase}-00:00:00`, "YYYY:MM:DD-HH:mm:ss", "America/New_York")
                        .utc()
                        .format("YYYY:MM:DD-HH:mm:ss");
      endDate   = moment.tz(`${fechaBase}-10:15:00`, "YYYY:MM:DD-HH:mm:ss", "America/New_York")
    }

    const epics = Array.from(new Set(epicsParam.split(",").map(e => e.trim())));
    let responseData = {};
    let waitingEpics = [];

    for (const epic of epics) {
      try {
        const historicalData = await getHistoricalPrices(epic, resolution, startDate, endDate);

        if (historicalData?.prices?.length) {
          historicalData.prices.forEach(v => {
            v.fechaMX = convertirAMX(v.snapshotTime);
          });
        }

        responseData[epic] = {
          live: latestData[epic] || {},
          historical: historicalData,
          range: { startDate, endDate, timezone: "America/New_York" },
          timestamp: new Date().toISOString()
        };
        console.log(`✅ Datos históricos obtenidos para ${epic} | Velas: ${historicalData?.prices?.length || 0}`);
      } catch (err) {
        console.error(`❌ Error obteniendo precios históricos de ${epic}:`, err.message);
        responseData[epic] = { error: "No se pudo obtener precios históricos" };
      }

      if (!Object.keys(latestData[epic] || {}).length) waitingEpics.push(epic);
    }

    res.json({
      status: waitingEpics.length === 0 ? "ok" : "waiting",
      data: responseData,
      waiting: waitingEpics,
      range: { startDate, endDate, resolution }
    });

  } catch (err) {
    console.error("Error en /metodo_1:", err.message);
    res.status(500).json({ message: "Error interno del servidor" });
  }
});



// --- Iniciar microservicio ---
app.listen(PORT, async () => {
  console.log(`🚀 Microservicio escuchando en puerto ${PORT}`);
  await startLightstreamer();
});
