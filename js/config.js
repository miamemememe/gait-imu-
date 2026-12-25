export const NORM_DB_VERSION = "三檔精簡常模（青年/中老年/老年 · 參考 Hollman 2011 & Robinson SI + 單目視覺誤差裕量）";

export const THRESHOLDS = {
  // 關鍵點可見度與遮擋控制
  visMin: 0.50,
  legVisMin: 0.52,
  sideLegVisMin: 0.42,
  maxOcclusionFrames: 8,
  maxLegExtrapSec: 0.25,

  // 抗跳動濾波與生理限幅參數
  medianWindow: 3,
  filterMinCutoff: 1.0,
  filterBeta: 0.05,
  avatarMinCutoff: 1.6,
  avatarBeta: 0.08,
  maxKneeDegPerSec: 360,
  unfreezeBlendFrames: 4,
  occlVelocityDecay: 0.72,
  swapGuardMargin: 0.65,

  // 視角判定（雙髖像素寬 / 軀幹像素高）
  frontHipRatioMin: 0.26,
  sideHipRatioMax: 0.16,

  // 校準與穩態步行窗口
  calibSec: 4.0,
  walkSec: 12.0,
  steadyTrimStartSec: 1.8,
  steadyTrimEndSec: 1.2,
  evalMinSec: 6.0,
  evalMinSteps: 6,

  // 臨床與系統通用閾值
  maeMax: 6.0,
  jitterSdMax: 1.2,
  tugErrMax: 0.5,
  tugHighRiskSec: 14,
  siHighRisk: 15,
  liftSiHighRisk: 28,
  liftMinClearDeg: 5.0,
  frontRomRatioMin: 0.65,
  imuR1R2Low: 0.75,
  imuTwistHigh: 22,
  stepMinIntervalMs: 320,

  // 微微下蹲默認參考閾值（實際以所選年齡組常模為準）
  crouchDeltaDeg: 8.0,
  crouchMaxSiPct: 15.0,

  // 單側褲袋 vs 腰部正中 IMU 對稱性融合權重
  centerImuSiWeight: 0.55,
  pocketImuSiWeight: 0.15,

  // 實時逐幀短期記憶與圖表刷新
  shortTermMemorySec: 3.5,
  shortTermMaxFrames: 180,
  swaySafeDeg: 9.5,
  swayHighRiskDeg: 12.5,
  romWindow: 240,
  romPercentileLow: 0.10,
  romPercentileHigh: 0.92,
  ankleDxPeakThresh: 0.035,
  waveWindow: 80,
  waveEvery: 2,
  radarEvery: 8
};

/**
 * 類 HiRAG 瀏覽器直連多密匙輪詢池（支援 GitHub Pages + iPad 直接呼叫）
 * - 直接將 4 把可用密匙填入 apiKeys 陣列；
 * - 請求超時、無反應或 401/429/5xx 會自動無縫切換下一把密匙。
 */
export const LLM_POOL_CONFIG = {
  enabled: true,
  // Agnes AI OpenAI 兼容接口（自動拼接 /chat/completions）
  baseUrl: "https://apihub.agnes-ai.com/v1",
  apiUrl: "https://apihub.agnes-ai.com/v1/chat/completions",
  model: "agnes-2.5-flash",
  timeoutMs: 25000,
  // agnes-2.5-flash 等推理模型開啟 response_format 易變慢或卡死，預設關閉改由提示詞+容錯解析
  useResponseFormat: false,
  // 設為 true 時強制跳過遠程 API，直接秒出本地臨床規則報告
  forceLocalFallback: false,
  temperature: 0.25,
  // 多密匙輪詢池（目前放 2 把即可，最多可放到 4 把；無反應或限流自動切換下一把）
  apiKeys: [
    "sk-6ESdrpOlA90MtHm596savZPyy0AEl9l4JYbbxEaAeY4WiYOb",
    "sk-PX8OnyMjE9SIUxVcw9kvpfsRMILcdBE8oECVdpoHHIbYQxpr"
  ]
};

// 若部署了私有 MQTT，在此填入 wss 地址與鑒權資訊；留空則僅走局域網本地 WSS
export const PRIVATE_MQTT_CONFIG = {
  enabled: false,
  brokerUrl: "",
  username: "",
  password: "",
  topicPrefix: "gait_private/room_"
};

const CDN = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
export const WASM_URL = `${CDN}/wasm`;
export const MODEL_URL = (variant) =>
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${variant}/float16/1/pose_landmarker_${variant}.task`;