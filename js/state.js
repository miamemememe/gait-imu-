export const state = {
  visionResolver: null,
  poseLandmarker: null,
  firstFrameRecorded: false,
  lastVideoTime: -1,

  totalFrames: 0,
  droppedFrames: 0,
  fpsFrameCount: 0,
  lastFpsTime: performance.now(),
  currentFps: 0,

  maeCollecting: false,
  maeSamples: [],

  jitterCollecting: false,
  jitterRawSamples: [],
  jitterFilteredSamples: [],

  // 狀態機：WAIT_OK -> CALIBRATING -> READY_TO_WALK -> WALKING -> COMPLETED
  tugState: "WAIT_OK",
  okGestureEnabled: true,
  okHoldFrames: 0,
  calibStartMs: 0,
  tugStartMs: 0,
  phaseStartMs: 0,
  tugFinalSec: 0,
  steadyDurSec: 0,
  subPhases: { s2sSec: 0, walkSec: 0, turnSec: 0, st2sSec: 0 },
  sitBaselineY: null,
  initialShoulderYaw: null,

  // 視角與遮擋追蹤
  viewMode: "OBLIQUE", // "FRONT" | "OBLIQUE" | "SIDE"
  hipTorsoRatio: 0.25,
  occlusionStreak: 0,
  lastGoodPose: null,
  avgVis: 0,
  minVis: 0,
  dropRatePct: 0,
  legOccludedL: false,
  legOccludedR: false,
  occludedFramesL: 0,
  occludedFramesR: 0,
  walkTotalFrames: 0,

  // 站立校準基線（軀幹 + 雙膝微蹲基準）
  calibFrames: 0,
  returnStableFrames: 0,
  calibPitchArr: [],
  calibRollArr: [],
  calibKneeLArr: [],
  calibKneeRArr: [],
  trunkPitchBase: null,
  trunkRollBase: null,
  trunkBaselineDeg: null,
  kneeBaseL: 2.0,
  kneeBaseR: 2.0,

  // 微微下蹲（對稱性屈膝步態）狀態
  crouchDetected: false,
  crouchDeltaL: 0,
  crouchDeltaR: 0,
  stanceMinL: 0,
  stanceMinR: 0,

  leftRomArr: [],
  rightRomArr: [],
  leftLiftArr: [],
  rightLiftArr: [],
  leftLiftAngleArr: [],
  rightLiftAngleArr: [],
  leftAnkYArr: [],
  rightAnkYArr: [],
  trunkRollArr: [],
  trunkPitchArr: [],
  shTiltArr: [],
  liftAngleL: 0,
  liftAngleR: 0,
  leftStepTimes: [],
  rightStepTimes: [],
  stepEvents: [], // [{ side: "L"|"R", tMs: number }]
  prevAnkleDiffY: 0,
  prevAnkleDx: 0,
  prevAnkleDxSlope: 0,
  prevAnkleDistL: 0,
  prevAnkleDistR: 0,
  prevVelL: 0,
  prevVelR: 0,

  walkPoseSamples: [],
  walkImuSamples: [],

  lastFiltL: 0,
  lastFiltR: 0,
  lastMetrics: null,
  lastTelemetry: null,
  chatHistory: [],

  imuConnected: false,
  sessionRoom: (() => {
    try {
      const p = new URLSearchParams(location.search).get("room");
      return p ? p.trim() : "";
    } catch {
      return "";
    }
  })(),
  imuArrivalTimes: [],
  mockTimer: null,
  latestImu: {
    seq: 0,
    wearPos: "waist_center",
    cadenceSpm: 0,
    imuSiPct: 0,
    r1r2Ratio: 1.0,
    twistAsymPct: 0,
    gyroRollRms: 0,
    gyroYawPeak: 0,
    tremorRms: 0,
    gyroYawDegS: 0,
    sensorMode: "Waiting",
    updatedAtMs: 0
  },
  fusedCadenceSpm: 0,

  chartTick: 0
};