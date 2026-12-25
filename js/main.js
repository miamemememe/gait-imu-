import { initCharts } from "./charts.js";
import { initCamera } from "./pose.js";
import { connectImuSocket } from "./imu.js";
import { bindUI } from "./ui.js";
import { initWirelessQrCode } from "./llm.js";

initCharts();

initCamera().catch((err) => {
  const el = document.getElementById("m_load");
  if (el) {
    el.innerHTML = `<span class="fail">攝像頭啟動失敗：${err.message}<br>請使用 https:// 或 localhost 訪問並允許攝像頭權限。</span>`;
  }
  console.error("[main] initCamera 失敗:", err);
});

try {
  bindUI();
} catch (err) {
  console.error("[main] bindUI 失敗（不影響攝像頭與 IMU）:", err);
}

initWirelessQrCode()
  .catch((err) => console.warn("[main] QR 初始化失敗:", err))
  .finally(() => connectImuSocket());