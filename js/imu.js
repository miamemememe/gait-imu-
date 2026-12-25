import { $, setText, setHtml } from "./dom.js";
import { state } from "./state.js";
import { PRIVATE_MQTT_CONFIG } from "./config.js";
import { calcStdDev } from "./math.js";
import { recordImuPacket } from "./recorder.js";

const topicFor = (room) => `${PRIVATE_MQTT_CONFIG.topicPrefix}${room}`;

const WEAR_LABELS = {
  waist_center: "腰部正中(自動)",
  pocket_left: "左褲袋",
  pocket_right: "右褲袋"
};

let lastReceivedSeq = -1;
const mqttClients = [];
let currentTopic = "";
let desiredRoom = "8888";
let localWsOpen = false;
let wsReconnectTimer = null;

export function handleImuPacket(packetStr, channelTag = "本地直連") {
  const now = performance.now();
  let data;
  try {
    data = JSON.parse(packetStr);
  } catch {
    return;
  }

  if (data.seq && data.seq === lastReceivedSeq) return;
  if (data.seq) lastReceivedSeq = data.seq;

  state.imuArrivalTimes.push(now);
  if (state.imuArrivalTimes.length > 40) state.imuArrivalTimes.shift();

  const wearPos = data.wearPos || "waist_center";
  const wearLabel = WEAR_LABELS[wearPos] || "腰部正中(自動)";

  let lastIntervalMs = 250;
  if (state.imuArrivalTimes.length >= 2) {
    const intervals = [];
    for (let i = 1; i < state.imuArrivalTimes.length; i++) {
      intervals.push(state.imuArrivalTimes[i] - state.imuArrivalTimes[i - 1]);
    }
    lastIntervalMs = intervals.at(-1);
    const avgDt = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const sdDt = calcStdDev(intervals);

    setHtml(
      "s_imuInterval",
      `<span class="pass">${avgDt.toFixed(1)} ms · #${data.seq || state.imuArrivalTimes.length} (${wearLabel})</span>`
    );
    setText(
      "s_imuJitter",
      `±${sdDt.toFixed(0)}ms | 步頻:${data.cadenceSpm || 0} | SI:${data.imuSiPct || 0}% | R1/R2:${data.r1r2Ratio ?? "--"} | 扭轉:${data.twistAsymPct || 0}%`
    );
    const badge = $("imuConnBadge");
    if (badge) {
      badge.textContent = `已連線 · ${wearLabel}`;
      badge.className = "card-sub pass";
    }
    setText("e_imuWearSub", `手機佩戴：${wearLabel} · 步頻 ${data.cadenceSpm || 0} 步/分 · 扭轉 ${data.twistAsymPct || 0}%`);
  }

  state.imuConnected = true;
  state.latestImu = {
    seq: data.seq || 0,
    wearPos,
    cadenceSpm: data.cadenceSpm || 0,
    imuSiPct: data.imuSiPct || 0,
    r1r2Ratio: data.r1r2Ratio ?? 1.0,
    twistAsymPct: data.twistAsymPct || 0,
    gyroRollRms: data.gyroRollRms || 0,
    gyroYawPeak: data.gyroYawPeak || 0,
    tremorRms: data.tremorRms || 0,
    gyroYawDegS: data.gyroYawDegS || 0,
    sensorMode: `${data.sensorMode || "手機 IMU"} (${wearLabel})`,
    updatedAtMs: now
  };

  // 若當前正在進行步行評估，同步保存連續 IMU 數據供本輪導出
  if (state.tugState === "WALKING") {
    state.walkImuSamples.push({
      relMs: Number((now - state.tugStartMs).toFixed(1)),
      seq: data.seq || 0,
      wearPos,
      cadenceSpm: data.cadenceSpm || 0,
      imuSiPct: data.imuSiPct || 0,
      r1r2Ratio: data.r1r2Ratio ?? 1.0,
      twistAsymPct: data.twistAsymPct || 0,
      gyroRollRms: data.gyroRollRms || 0,
      gyroYawPeak: data.gyroYawPeak || 0,
      tremorRms: data.tremorRms || 0
    });
  }

  recordImuPacket(data, now, lastIntervalMs);
}

function connectLocalWs() {
  if (location.hostname.endsWith("github.io") || location.protocol === "file:") return;
  try {
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${wsProto}//${location.host}`);
    ws.onopen = () => {
      localWsOpen = true;
      if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    };
    ws.onclose = () => {
      localWsOpen = false;
      if (!wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => { wsReconnectTimer = null; connectLocalWs(); }, 3000);
      }
    };
    ws.onerror = () => { localWsOpen = false; };
    ws.onmessage = (e) => handleImuPacket(e.data, "本地直連");
  } catch {}
}

export function connectImuSocket() {
  connectLocalWs();

  if (PRIVATE_MQTT_CONFIG.enabled && PRIVATE_MQTT_CONFIG.brokerUrl && window.mqtt) {
    try {
      const client = window.mqtt.connect(PRIVATE_MQTT_CONFIG.brokerUrl, {
        connectTimeout: 4000,
        username: PRIVATE_MQTT_CONFIG.username || undefined,
        password: PRIVATE_MQTT_CONFIG.password || undefined
      });
      client.on("connect", () => {
        mqttClients.push(client);
        currentTopic = topicFor(state.sessionRoom || desiredRoom);
        client.subscribe(currentTopic);
      });
      client.on("message", (_t, payload) => {
        if (localWsOpen) return;
        handleImuPacket(payload.toString(), "私有MQTT");
      });
    } catch {}
  }
}

export function subscribeRoomTopic(roomId) {
  desiredRoom = (roomId || "8888").trim();
  const nextTopic = topicFor(desiredRoom);
  mqttClients.forEach((client) => {
    if (client.connected) {
      if (currentTopic && currentTopic !== nextTopic) client.unsubscribe(currentTopic);
      client.subscribe(nextTopic);
    }
  });
  currentTopic = nextTopic;
}

export function toggleMockImu(btn) {
  if (state.mockTimer) {
    clearInterval(state.mockTimer);
    state.mockTimer = null;
    if (btn) btn.textContent = "模擬 IMU";
    return;
  }

  let seq = 10000;
  if (btn) btn.textContent = "停止模擬 IMU";
  state.mockTimer = setInterval(() => {
    seq++;
    const nowMs = Math.round(performance.now());
    const mockSamples = [];
    for (let i = 0; i < 12; i++) {
      const phase = (seq * 12 + i) * 0.25;
      const mag = Number((9.8 + Math.sin(phase) * 1.6).toFixed(3));
      mockSamples.push({
        tMs: nowMs - (12 - i) * 20, ax: 0.2, ay: Number((mag * 0.95).toFixed(3)), az: 1.8,
        mag, gx: 4.5, gy: Number((Math.cos(phase) * 22).toFixed(1)), gz: 3.1, isPeak: i === 6 ? 1 : 0
      });
    }
    handleImuPacket(
      JSON.stringify({
        seq, wearPos: "waist_center", cadenceSpm: 104, imuSiPct: 4.5,
        r1r2Ratio: 0.96, twistAsymPct: 6.2, gyroRollRms: 8.5, gyroYawPeak: 18.0,
        tremorRms: 0.08, gyroYawDegS: 16.5, sensorMode: "本機模擬流", samples: mockSamples, ts: Date.now()
      }),
      "本機模擬"
    );
  }, 250);
}