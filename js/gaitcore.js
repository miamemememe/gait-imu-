/**
 * gaitCore.js — 步態分析純算法核心（零 DOM 依賴，單一數據源）
 * 供主項目 (metrics.js / llm.js)、離線視頻測試台 (video_batch_tester.html) 與 Node 測試統一調用。
 *
 * 包含：
 * 1) 視角與偏航角判定、防左右腿互換、單腿遮擋判定（正側解除遠側髖一票否決）
 * 2) 寬鬆長褲優化：腳跟錨定腳踝 + 大腿/小腿剛體骨長比例約束
 * 3) 鞋底觀測：腳跟(29/30) + 腳尖(31/32) 鞋底最低點淨空離地角 & 鞋底俯仰擺幅 (Heel-Strike / Toe-Off)
 * 4) 雙軌搖擺（肩-髖主軸 + 重心相對雙踝橫向擺動）與自適應波峰 / 去偏置步時 SI
 * 5) 穩態窗口匯總與全判據臨床常模評估
 */
import { THRESHOLDS, NORM_DB_VERSION } from "./config.js";
import { calc3DAngle, calc2DAngle, percentile, median, calcAlternatingStepSi } from "./math.js";

export { NORM_DB_VERSION };

/**
 * 三檔精簡步態參考常模（考慮單目視覺 ~3°~5° 測量誤差，不再偽精細拆 10 歲檔）：
 * - youth        : 青年 (18–49 歲)
 * - middle_elder : 中老年 (50–74 歲，默認組)
 * - senior       : 老年 / 高齡 (75 歲及以上)
 */
export const CLINICAL_NORMS = {
  youth: {
    label: "青年參考組 (18–49 歲)",
    romMean: 42.0, romSd: 5.5, romCutOff: 28.0,
    siMean: 4.5,   siSd: 2.5,  siCutOff: 12.0,
    swayMean: 2.8, swaySd: 1.3, swayCutOff: 8.0, swayHighCutOff: 10.5,
    liftFloorDeg: 6.0, crouchDeltaDeg: 7.0,
    cadenceMean: 112, cadenceCutOff: 94
  },
  middle_elder: {
    label: "中老年參考組 (50–74 歲)",
    romMean: 34.0, romSd: 6.0, romCutOff: 22.0,
    siMean: 6.5,   siSd: 3.2,  siCutOff: 15.0,
    swayMean: 4.0, swaySd: 1.8, swayCutOff: 9.5, swayHighCutOff: 12.5,
    liftFloorDeg: 5.0, crouchDeltaDeg: 8.0,
    cadenceMean: 102, cadenceCutOff: 84
  },
  senior: {
    label: "高齡老年參考組 (75 歲及以上)",
    romMean: 28.0, romSd: 6.5, romCutOff: 18.0,
    siMean: 8.0,   siSd: 3.6,  siCutOff: 17.0,
    swayMean: 5.0, swaySd: 2.0, swayCutOff: 11.0, swayHighCutOff: 14.0,
    liftFloorDeg: 4.0, crouchDeltaDeg: 9.0,
    cadenceMean: 92,  cadenceCutOff: 74
  }
};

/** 兼容舊下拉值 (adult / 60_69 / 70_79 / 80_plus) 自動映射到三檔常模 */
export function resolveAgeGroupKey(rawKey) {
  if (rawKey === "youth" || rawKey === "adult") return "youth";
  if (rawKey === "senior" || rawKey === "80_plus") return "senior";
  return "middle_elder"; // 60_69 / 70_79 / middle_elder 統一歸入中老年
}

/** 防左右腿互換守衛 */
export function createSwapGuard() {
  let prevLower = null;
  return {
    reset() { prevLower = null; },
    guard(normLm, worldLm) {
      if (!prevLower) {
        prevLower = {
          lk: { x: normLm[25].x, y: normLm[25].y },
          rk: { x: normLm[26].x, y: normLm[26].y },
          la: { x: normLm[27].x, y: normLm[27].y },
          ra: { x: normLm[28].x, y: normLm[28].y }
        };
        return { normLm, worldLm, swapped: false };
      }
      const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
      const direct = d(normLm[25], prevLower.lk) + d(normLm[26], prevLower.rk) + d(normLm[27], prevLower.la) + d(normLm[28], prevLower.ra);
      const swap = d(normLm[25], prevLower.rk) + d(normLm[26], prevLower.lk) + d(normLm[27], prevLower.ra) + d(normLm[28], prevLower.la);
      let outN = normLm;
      let outW = worldLm;
      let swapped = false;
      if (direct > 0.14 && swap < direct * THRESHOLDS.swapGuardMargin) {
        outN = normLm.slice();
        outW = worldLm.slice();
        for (const [lIdx, rIdx] of [[25, 26], [27, 28], [29, 30], [31, 32]]) {
          [outN[lIdx], outN[rIdx]] = [outN[rIdx], outN[lIdx]];
          [outW[lIdx], outW[rIdx]] = [outW[rIdx], outW[lIdx]];
        }
        swapped = true;
      }
      prevLower = {
        lk: { x: outN[25].x, y: outN[25].y },
        rk: { x: outN[26].x, y: outN[26].y },
        la: { x: outN[27].x, y: outN[27].y },
        ra: { x: outN[28].x, y: outN[28].y }
      };
      return { normLm: outN, worldLm: outW, swapped };
    }
  };
}

/** 視角與偏航角判定 */
export function classifyViewMode(normLm, worldLm, prevRatio = 0.25) {
  const hipW = Math.abs(normLm[23].x - normLm[24].x);
  const shW = Math.abs(normLm[11].x - normLm[12].x);
  const torsoH = Math.max(0.08, Math.abs((normLm[23].y + normLm[24].y) / 2 - (normLm[11].y + normLm[12].y) / 2));
  const hipTorsoRatio = 0.8 * prevRatio + 0.2 * ((hipW * 0.65 + shW * 0.35) / torsoH);

  const hipDx = Math.abs(worldLm[23].x - worldLm[24].x);
  const hipDz = Math.abs((worldLm[23].z ?? 0) - (worldLm[24].z ?? 0));
  const yawDeg = Math.atan2(hipDz, Math.max(0.01, hipDx)) * (180 / Math.PI);
  const zDiff = (worldLm[23].z ?? 0) - (worldLm[24].z ?? 0);
  const nearSide = Math.abs(zDiff) < 0.04 ? "FRONT_EVEN" : (zDiff < 0 ? "LEFT_NEAR" : "RIGHT_NEAR");

  // 結合 2D 髖高比與 3D 偏航角判定視角（yawDeg <= 20° 且髖高比 >= 0.24 即明確為正面，避免 0.27 卡邊誤切斜側）
  const viewMode =
    (hipTorsoRatio >= 0.26 || (yawDeg <= 20 && hipTorsoRatio >= 0.24)) ? "FRONT" :
    (hipTorsoRatio <= THRESHOLDS.sideHipRatioMax || yawDeg >= 65) ? "SIDE" : "OBLIQUE";

  return { viewMode, hipTorsoRatio, yawDeg, nearSide };
}

/** 單腿獨立遮擋判定（正側面解除遠側髖一票否決） */
export function detectLegOcclusion(normLm, worldLm, viewMode) {
  const visOf = (i) => Math.min(normLm[i]?.visibility ?? 0, worldLm[i]?.visibility ?? 0);
  const isSide = viewMode === "SIDE";
  const leftVis = isSide ? Math.min(visOf(25), visOf(27)) : Math.min(visOf(23), visOf(25), visOf(27));
  const rightVis = isSide ? Math.min(visOf(26), visOf(28)) : Math.min(visOf(24), visOf(26), visOf(28));
  const visThresh = isSide ? 0.42 : THRESHOLDS.legVisMin;

  const kneeDist = Math.hypot(normLm[25].x - normLm[26].x, normLm[25].y - normLm[26].y);
  const overlapNear = viewMode !== "FRONT" && kneeDist < (isSide ? 0.022 : 0.032);
  const occlL = leftVis < visThresh || (overlapNear && (worldLm[25].z ?? 0) > (worldLm[26].z ?? 0) + 0.04 && leftVis < (isSide ? 0.45 : 0.72));
  const occlR = rightVis < visThresh || (overlapNear && (worldLm[26].z ?? 0) > (worldLm[25].z ?? 0) + 0.04 && rightVis < (isSide ? 0.45 : 0.72));

  const lowerVis = [23, 24, 25, 26, 27, 28].map(visOf);
  const avgVis = lowerVis.reduce((a, b) => a + b, 0) / lowerVis.length;
  return { occlL, occlR, leftVis, rightVis, avgVis };
}

/**
 * 腳踝丟失應急補充線路：
 * 正常能看清腳踝 (vAnk >= 0.35) 時 0 混入、保持最高精度；
 * 僅當寬鬆褲腳徹底蓋住腳踝 (vAnk < 0.35) 且鞋跟清晰 (vHeel >= 0.55) 時，自動靜默切換鞋跟兜底。
 */
export function anchorAnkleWithHeel(lm, ankleIdx, heelIdx) {
  const ank = lm[ankleIdx];
  const heel = lm[heelIdx];
  if (!heel) return ank;
  const vAnk = ank.visibility ?? 0;
  const vHeel = heel.visibility ?? 0;
  if (vAnk >= 0.35 || vHeel < 0.55) return ank;
  return {
    x: ank.x * 0.35 + heel.x * 0.65,
    y: ank.y * 0.35 + heel.y * 0.65,
    z: (ank.z ?? 0) * 0.35 + (heel.z ?? 0) * 0.65,
    visibility: vHeel * 0.85,
    usedHeelFallback: true
  };
}

/** 寬鬆長褲優化 2：大腿/小腿剛體骨長比例約束 */
export function createBoneRatioGuard() {
  const st = { refL: 0.51, refR: 0.51, initL: false, initR: false };
  return {
    reset() { st.initL = false; st.initR = false; },
    check(side, hip, knee, ankle, aspectRatio) {
      const lThigh = Math.hypot((hip.x - knee.x) * aspectRatio, hip.y - knee.y);
      const lShank = Math.hypot((knee.x - ankle.x) * aspectRatio, knee.y - ankle.y);
      const total = lThigh + lShank;
      if (total < 0.08) return false;
      const ratio = lThigh / total;
      const refKey = side === "L" ? "refL" : "refR";
      const initKey = side === "L" ? "initL" : "initR";
      if (ratio >= 0.38 && ratio <= 0.64) {
        if (!st[initKey]) {
          st[refKey] = ratio;
          st[initKey] = true;
        } else if (Math.abs(ratio - st[refKey]) < 0.08) {
          st[refKey] = 0.96 * st[refKey] + 0.04 * ratio;
        }
      }
      return Math.abs(ratio - st[refKey]) > 0.09;
    }
  };
}

/**
 * 鞋底觀測：結合腳跟 (29/30) 與腳尖 (31/32) 計算：
 * - soleBottomY：鞋底最低點 y（真正離地淨空基準，可捕捉腳尖拖地）
 * - solePitchDeg：鞋底俯仰角（正=腳尖翹起/腳跟先著地，負=腳跟抬起/蹬地離地）
 * - soleValid：鞋底兩點可見度是否達標
 */
export function measureFootSole(normLm, aspectRatio, heelIdx, toeIdx, ankFallback) {
  const heel = normLm[heelIdx];
  const toe = normLm[toeIdx];
  const vHeel = heel?.visibility ?? 0;
  const vToe = toe?.visibility ?? 0;
  const soleValid = Boolean(heel && toe && vHeel >= 0.30 && vToe >= 0.30);

  if (!soleValid) {
    return { soleBottomY: ankFallback.y, solePitchDeg: 0, soleValid: false };
  }
  const soleBottomY = Math.max(heel.y, toe.y);
  const dx = Math.max(0.015, Math.abs(toe.x - heel.x) * aspectRatio);
  // 畫面 y 向下為正：heel.y - toe.y > 0 表示腳尖高於腳跟（正常腳跟著地翹腳尖）
  const solePitchDeg = Math.atan2(heel.y - toe.y, dx) * (180 / Math.PI);
  return { soleBottomY, solePitchDeg, soleValid: true };
}

/** 單幀運動學特徵提取（供實時主項目與離線視頻共用） */
export function extractFrameFeatures(normLm, worldLm, aspectRatio, viewMode, occlL, occlR, boneGuard) {
  const visOf = (i) => Math.min(normLm[i]?.visibility ?? 0, worldLm[i]?.visibility ?? 0);
  const isSide = viewMode === "SIDE";

  const pelvisN = { x: (normLm[23].x + normLm[24].x) / 2, y: (normLm[23].y + normLm[24].y) / 2 };
  const hipL2D = visOf(23) >= 0.52 ? normLm[23] : pelvisN;
  const hipR2D = visOf(24) >= 0.52 ? normLm[24] : pelvisN;

  const ankLN = anchorAnkleWithHeel(normLm, 27, 29);
  const ankRN = anchorAnkleWithHeel(normLm, 28, 30);
  const ankLW = anchorAnkleWithHeel(worldLm, 27, 29);
  const ankRW = anchorAnkleWithHeel(worldLm, 28, 30);

  const driftL = !occlL && boneGuard ? boneGuard.check("L", hipL2D, normLm[25], ankLN, aspectRatio) : false;
  const driftR = !occlR && boneGuard ? boneGuard.check("R", hipR2D, normLm[26], ankRN, aspectRatio) : false;
  const effOcclL = occlL || driftL;
  const effOcclR = occlR || driftR;

  const rawL = isSide
    ? 180 - calc2DAngle(hipL2D, normLm[25], ankLN, aspectRatio)
    : 180 - calc3DAngle(worldLm[23], worldLm[25], ankLW);
  const rawR = isSide
    ? 180 - calc2DAngle(hipR2D, normLm[26], ankRN, aspectRatio)
    : 180 - calc3DAngle(worldLm[24], worldLm[26], ankRW);

  // 鞋底觀測（左腳 29/31，右腳 30/32）
  const soleL = measureFootSole(normLm, aspectRatio, 29, 31, ankLN);
  const soleR = measureFootSole(normLm, aspectRatio, 30, 32, ankRN);

  const legLenL = Math.hypot((normLm[23].x - ankLN.x) * aspectRatio, normLm[23].y - ankLN.y);
  const legLenR = Math.hypot((normLm[24].x - ankRN.x) * aspectRatio, normLm[24].y - ankRN.y);
  const refLegLen = Math.max(0.12, (legLenL + legLenR) / 2);

  // 雙軌搖擺特徵
  const midShN = { x: (normLm[11].x + normLm[12].x) / 2, y: (normLm[11].y + normLm[12].y) / 2 };
  const midHipN = { x: (normLm[23].x + normLm[24].x) / 2, y: (normLm[23].y + normLm[24].y) / 2 };
  const midAnkN = { x: (ankLN.x + ankRN.x) / 2, y: (ankLN.y + ankRN.y) / 2 };
  const torsoH = Math.max(0.08, Math.abs(midHipN.y - midShN.y));
  const fullBodyH = Math.max(0.16, Math.abs(midAnkN.y - midShN.y));

  const signedRollDeg = Math.atan2((midShN.x - midHipN.x) * aspectRatio, torsoH) * (180 / Math.PI);
  const comSwayDeg = Math.atan2((midShN.x - midAnkN.x) * aspectRatio, fullBodyH) * (180 / Math.PI);
  const shTiltDeg = Math.atan2(normLm[12].y - normLm[11].y, Math.max(0.03, Math.abs(normLm[12].x - normLm[11].x) * aspectRatio)) * (180 / Math.PI);
  const midShY = (worldLm[11].y + worldLm[12].y) / 2;
  const midShZ = (worldLm[11].z + worldLm[12].z) / 2;
  const signedPitchDeg = Math.atan2(midShZ, Math.max(0.05, Math.abs(midShY))) * (180 / Math.PI);

  return {
    rawL,
    rawR,
    effOcclL,
    effOcclR,
    driftL,
    driftR,
    ankYL: ankLN.y, // 僅在腳踝丟失時由鞋跟自動接管，正常幀使用純淨腳踝
    ankYR: ankRN.y,
    solePitchL: soleL.solePitchDeg,
    solePitchR: soleR.solePitchDeg,
    soleValidL: soleL.soleValid,
    soleValidR: soleR.soleValid,
    wAnkDiffY: ankLW.y - ankRW.y,
    refLegLen,
    signedRollDeg,
    comSwayDeg,
    shTiltDeg,
    signedPitchDeg
  };
}

/** 自適應波峰提取（避免把微蹲支撐期抖動誤當波峰） */
export function extractCyclePeaks(arr, minGap = 10) {
  if (!arr || arr.length < 10) return [];
  const low = percentile(arr, 0.12);
  const high = percentile(arr, 0.92);
  const rom = Math.max(0, high - low);
  if (rom < 10) return [];
  const thresh = Math.max(20, low + rom * 0.45);
  const peaks = [];
  for (let i = 2; i < arr.length - 2; i++) {
    const v = arr[i];
    if (v >= thresh && v >= arr[i - 1] && v >= arr[i + 1] && v >= arr[i - 2] && v >= arr[i + 2]) {
      if (!peaks.length || i - peaks[peaks.length - 1].idx >= minGap) {
        peaks.push({ idx: i, val: v });
      } else if (v > peaks[peaks.length - 1].val) {
        peaks[peaks.length - 1] = { idx: i, val: v };
      }
    }
  }
  return peaks;
}

/** 雙軌峰-峰搖擺計算（純 2D 高精度肩-髖主軸 + 重心橫向擺動，剔除高噪聲 3D z 軸 pitch 誤報） */
export function computeDualTrackSway(samples, viewMode) {
  if (!samples || samples.length <= 8) {
    return { trunkDeg: 0, trunkMaxDeg: 0, swayBiasDeg: 0, swayLeftPeak: 0, swayRightPeak: 0, unilateralSwaySide: "對稱" };
  }
  const rollVals = samples.map((s) => s.signedRollDeg ?? 0);
  const comVals = samples.map((s) => s.comSwayDeg ?? 0);
  const shTiltVals = samples.map((s) => s.shTiltDeg ?? 0);

  const rollP05 = percentile(rollVals, 0.05);
  const rollP95 = percentile(rollVals, 0.95);
  const rollRange = rollP95 - rollP05;
  const comRange = percentile(comVals, 0.95) - percentile(comVals, 0.05);
  const shTiltRange = viewMode === "FRONT" ? (percentile(shTiltVals, 0.95) - percentile(shTiltVals, 0.05)) : 0;

  const trunkDeg = viewMode === "FRONT"
    ? Math.max(rollRange, comRange * 1.1, shTiltRange * 0.85)
    : viewMode === "SIDE"
      ? Math.max(rollRange, comRange * 0.9)
      : Math.max(rollRange, comRange * 1.1);

  const trunkMaxDeg = Math.max(
    Math.max(...rollVals) - Math.min(...rollVals),
    Math.max(...comVals) - Math.min(...comVals)
  );

  // 單側搖擺/偏傾檢測：比較左傾峰值、右傾峰值與中位偏置角
  const swayBiasDeg = median(rollVals);
  const swayLeftPeak = Math.max(0, -rollP05);
  const swayRightPeak = Math.max(0, rollP95);
  let unilateralSwaySide = "對稱";
  if (viewMode !== "SIDE") {
    const asymGap = Math.abs(swayLeftPeak - swayRightPeak);
    if ((asymGap >= 4.5 || Math.abs(swayBiasDeg) >= 4.5) && Math.max(swayLeftPeak, swayRightPeak) >= 6.0) {
      unilateralSwaySide = swayLeftPeak > swayRightPeak ? "偏左側搖擺" : "偏右側搖擺";
    }
  }

  return {
    trunkDeg: Number(trunkDeg.toFixed(1)),
    trunkMaxDeg: Number(trunkMaxDeg.toFixed(1)),
    swayBiasDeg: Number(swayBiasDeg.toFixed(1)),
    swayLeftPeak: Number(swayLeftPeak.toFixed(1)),
    swayRightPeak: Number(swayRightPeak.toFixed(1)),
    unilateralSwaySide
  };
}

/** 穩態窗口綜合匯總（主項目與離線視頻 100% 同一套計算） */
export function summarizeGaitWindow(steady, {
  viewMode = "OBLIQUE",
  hasCalib = false,
  kneeBaseL = 18.0,
  kneeBaseR = 18.0,
  imuSiPct = 0,
  wearPos = "waist_center",
  imuFresh = false
} = {}) {
  const validLSamples = steady.filter((s) => !s.occlL);
  const validRSamples = steady.filter((s) => !s.occlR);
  const validL = validLSamples.map((s) => s.filtL);
  const validR = validRSamples.map((s) => s.filtR);

  const occlPctL = steady.length ? (steady.filter((s) => s.occlL).length / steady.length) * 100 : 0;
  const occlPctR = steady.length ? (steady.filter((s) => s.occlR).length / steady.length) * 100 : 0;

  const romL = validL.length > 8 ? percentile(validL, THRESHOLDS.romPercentileHigh) - percentile(validL, THRESHOLDS.romPercentileLow) : 0;
  const romR = validR.length > 8 ? percentile(validR, THRESHOLDS.romPercentileHigh) - percentile(validR, THRESHOLDS.romPercentileLow) : 0;
  const stanceMinL = validL.length > 8 ? percentile(validL, 0.12) : 0;
  const stanceMinR = validR.length > 8 ? percentile(validR, 0.12) : 0;

  const peaksObjL = extractCyclePeaks(validL);
  const peaksObjR = extractCyclePeaks(validR);
  const peakL = peaksObjL.length ? median(peaksObjL.map((p) => p.val)) : 0;
  const peakR = peaksObjR.length ? median(peaksObjR.map((p) => p.val)) : 0;

  // 獨立各腳鞋底地面基準（自身支撐期 P90 最大 y）計算鞋底淨空離地角
  let liftAngleL = 0;
  let liftAngleR = 0;
  if (validLSamples.length > 8) {
    const gL = percentile(validLSamples.map((s) => s.ankYL), 0.90);
    liftAngleL = percentile(validLSamples.map((s) => Math.asin(Math.max(0, Math.min(1, (gL - s.ankYL) / s.refLegLen))) * (180 / Math.PI)), 0.92);
  }
  if (validRSamples.length > 8) {
    const gR = percentile(validRSamples.map((s) => s.ankYR), 0.90);
    liftAngleR = percentile(validRSamples.map((s) => Math.asin(Math.max(0, Math.min(1, (gR - s.ankYR) / s.refLegLen))) * (180 / Math.PI)), 0.92);
  }
  const maxLiftAng = Math.max(liftAngleL, liftAngleR);
  const liftSi = maxLiftAng > 2 ? Math.min(60, (Math.abs(liftAngleL - liftAngleR) / maxLiftAng) * 100) : 0;
  const weakerLiftSide = liftAngleL < liftAngleR ? "左腿" : "右腿";

  // 鞋底俯仰擺幅 (P92 - P08)：觀測腳跟著地→腳尖蹬地的足踝靈活度
  const solePitchLArr = validLSamples.filter((s) => s.soleValidL).map((s) => s.solePitchL);
  const solePitchRArr = validRSamples.filter((s) => s.soleValidR).map((s) => s.solePitchR);
  const soleRomL = solePitchLArr.length > 8 ? percentile(solePitchLArr, 0.92) - percentile(solePitchLArr, 0.08) : 0;
  const soleRomR = solePitchRArr.length > 8 ? percentile(solePitchRArr, 0.92) - percentile(solePitchRArr, 0.08) : 0;
  const soleHeelStrikeL = solePitchLArr.length > 8 ? percentile(solePitchLArr, 0.90) : 0;
  const soleHeelStrikeR = solePitchRArr.length > 8 ? percentile(solePitchRArr, 0.90) : 0;

  // 去直流偏置交替步態事件：FRONT 正面改用 2D 腳踝抬升波峰（不受正面 z 軸深度噪聲干擾），斜/側面用膝角波峰
  let peakStepEvents = [];
  if (viewMode === "FRONT" && validLSamples.length > 10 && validRSamples.length > 10) {
    const gL = percentile(validLSamples.map((s) => s.ankYL), 0.90);
    const gR = percentile(validRSamples.map((s) => s.ankYR), 0.90);
    const liftSeqL = validLSamples.map((s) => Math.max(0, (gL - s.ankYL) / s.refLegLen) * 100);
    const liftSeqR = validRSamples.map((s) => Math.max(0, (gR - s.ankYR) / s.refLegLen) * 100);
    const extractLiftPeaks = (arr, minGap = 9) => {
      const hi = percentile(arr, 0.95);
      const lo = percentile(arr, 0.15);
      if (hi - lo < 4) return [];
      const th = lo + (hi - lo) * 0.45;
      const out = [];
      for (let i = 2; i < arr.length - 2; i++) {
        const v = arr[i];
        if (v >= th && v >= arr[i - 1] && v >= arr[i + 1] && v >= arr[i - 2] && v >= arr[i + 2]) {
          if (!out.length || i - out[out.length - 1].idx >= minGap) out.push({ idx: i, val: v });
          else if (v > out[out.length - 1].val) out[out.length - 1] = { idx: i, val: v };
        }
      }
      return out;
    };
    const lpL = extractLiftPeaks(liftSeqL);
    const lpR = extractLiftPeaks(liftSeqR);
    peakStepEvents = [
      ...lpL.map((p) => ({ side: "L", tMs: validLSamples[p.idx].tMs })),
      ...lpR.map((p) => ({ side: "R", tMs: validRSamples[p.idx].tMs }))
    ].sort((a, b) => a.tMs - b.tMs);
  } else {
    peakStepEvents = [
      ...peaksObjL.map((p) => ({ side: "L", tMs: validLSamples[p.idx].tMs })),
      ...peaksObjR.map((p) => ({ side: "R", tMs: validRSamples[p.idx].tMs }))
    ].sort((a, b) => a.tMs - b.tMs);
  }

  const dcAnkle = steady.length ? median(steady.map((s) => s.wAnkDiffY ?? 0)) : 0;
  const zeroStepEvents = [];
  let prevC = 0;
  for (const s of steady) {
    const c = (s.wAnkDiffY ?? 0) - dcAnkle;
    const lastE = zeroStepEvents.at(-1);
    const canS = !lastE || s.tMs - lastE.tMs > THRESHOLDS.stepMinIntervalMs;
    if (c > 0.012 && prevC <= 0.012 && canS) zeroStepEvents.push({ side: "L", tMs: s.tMs });
    else if (c < -0.012 && prevC >= -0.012 && canS) zeroStepEvents.push({ side: "R", tMs: s.tMs });
    prevC = c;
  }
  const stepEvents = (peaksObjL.length >= 2 && peaksObjR.length >= 2) ? peakStepEvents : zeroStepEvents;
  const { si: visTimeSi, cadenceSpm } = calcAlternatingStepSi(stepEvents);

  const romAvg = 0.5 * (romL + romR);
  const romSymSi = romAvg > 12 ? Math.min(45, (Math.abs(romL - romR) / romAvg) * 100) : 0;
  const visAmpSi = viewMode === "FRONT" ? Math.min(45, liftSi) : romSymSi;

  const isSidePocket = wearPos === "pocket_left" || wearPos === "pocket_right";
  const imuWeight = isSidePocket ? THRESHOLDS.pocketImuSiWeight : THRESHOLDS.centerImuSiWeight;
  const visBaseSi = visTimeSi > 0 ? visTimeSi * 0.40 + visAmpSi * 0.60 : visAmpSi;
  let si = visBaseSi;
  if (imuFresh && imuSiPct > 0) {
    const effectiveImuSi = isSidePocket && visAmpSi < 10 ? Math.min(imuSiPct, visBaseSi + 6) : imuSiPct;
    si = visBaseSi * (1 - imuWeight) + effectiveImuSi * imuWeight;
  }
  si = Number(Math.min(45, Math.max(0, si)).toFixed(1));

  const { trunkDeg, trunkMaxDeg, swayBiasDeg, swayLeftPeak, swayRightPeak, unilateralSwaySide } = computeDualTrackSway(steady, viewMode);

  const effBaseL = hasCalib ? kneeBaseL : 18.0;
  const effBaseR = hasCalib ? kneeBaseR : 18.0;
  const crouchDeltaL = Math.max(0, stanceMinL - effBaseL);
  const crouchDeltaR = Math.max(0, stanceMinR - effBaseR);
  const crouchThresh = hasCalib ? THRESHOLDS.crouchDeltaDeg : 8.0;
  const crouchDetected =
    si <= THRESHOLDS.crouchMaxSiPct &&
    Math.max(romL, romR) > 18 &&
    ((crouchDeltaL >= crouchThresh && crouchDeltaR >= crouchThresh) ||
      (crouchDeltaL >= crouchThresh && occlPctR > 35) ||
      (crouchDeltaR >= crouchThresh && occlPctL > 35));

  return {
    viewMode,
    steadyFrames: steady.length,
    occludedPctL: Number(occlPctL.toFixed(1)),
    occludedPctR: Number(occlPctR.toFixed(1)),
    kneeBaseL: Number(effBaseL.toFixed(1)),
    kneeBaseR: Number(effBaseR.toFixed(1)),
    stanceMinL: Number(stanceMinL.toFixed(1)),
    stanceMinR: Number(stanceMinR.toFixed(1)),
    crouchDeltaL: Number(crouchDeltaL.toFixed(1)),
    crouchDeltaR: Number(crouchDeltaR.toFixed(1)),
    crouchDetected,
    romL: Number(romL.toFixed(1)),
    romR: Number(romR.toFixed(1)),
    peakL: Number(peakL.toFixed(1)),
    peakR: Number(peakR.toFixed(1)),
    liftAngleL: Number(liftAngleL.toFixed(1)),
    liftAngleR: Number(liftAngleR.toFixed(1)),
    liftSi: Number(liftSi.toFixed(1)),
    weakerLiftSide,
    soleRomL: Number(soleRomL.toFixed(1)),
    soleRomR: Number(soleRomR.toFixed(1)),
    soleHeelStrikeL: Number(soleHeelStrikeL.toFixed(1)),
    soleHeelStrikeR: Number(soleHeelStrikeR.toFixed(1)),
    totalSteps: stepEvents.length,
    cadenceSpm,
    visTimeSi: Number(visTimeSi.toFixed(1)),
    visAmpSi: Number(visAmpSi.toFixed(1)),
    si,
    trunkDeg,
    trunkMaxDeg,
    swayBiasDeg,
    swayLeftPeak,
    swayRightPeak,
    unilateralSwaySide
  };
}

/** 統一臨床常模與全判據評估（含鞋底觀測輔助判據） */
export function evaluateClinicalCriteria(m, ageGroup = "middle_elder", extra = {}) {
  const groupKey = resolveAgeGroupKey(ageGroup);
  const norm = CLINICAL_NORMS[groupKey] || CLINICAL_NORMS.middle_elder;
  const viewMode = m.viewMode || "OBLIQUE";
  const minRom = Math.min(m.romL || 0, m.romR || 0);
  const maxRom = Math.max(m.romL || 0, m.romR || 0);
  const romDiff = Math.abs((m.romL || 0) - (m.romR || 0));
  const romRatio = maxRom > 8 ? minRom / maxRom : 1;
  const peakDiff = m.peakL > 0 && m.peakR > 0 ? Math.abs(m.peakL - m.peakR) : 0;
  const weakerSide = (m.romL || 0) < (m.romR || 0) ? "左膝" : "右膝";
  const weakerLiftSide = m.weakerLiftSide || ((m.liftAngleL || 0) < (m.liftAngleR || 0) ? "左腿" : "右腿");

  const occlPctL = m.occludedPctL ?? 0;
  const occlPctR = m.occludedPctR ?? 0;
  const highOccl = occlPctL > 35 || occlPctR > 35;
  const extremeSideOccl = (m.hipTorsoRatio != null && m.hipTorsoRatio < 0.08) && (occlPctL > 25 || occlPctR > 25);
  const severeSingleOccl = occlPctL > 65 || occlPctR > 65 || extremeSideOccl;

  const zRom = Number(((minRom - norm.romMean) / norm.romSd).toFixed(2));
  const zSi = Number((((m.si || 0) - norm.siMean) / norm.siSd).toFixed(2));
  const zSway = Number((((m.trunkDeg || 0) - norm.swayMean) / norm.swaySd).toFixed(2));

  let riskPoints = 0;
  const criteria = [];

  // 1. 採樣質量與單腿嚴重遮擋門控
  const avgVis = m.avgVis ?? 0.9;
  const steadyFrames = m.steadyFrames ?? 100;
  const qualPass = avgVis >= 0.45 && steadyFrames >= 25 && !severeSingleOccl;
  criteria.push({
    name: "採樣質量與可見度",
    value: `穩態 ${steadyFrames} 幀 · 可見度 ${avgVis} · 遮擋 L ${occlPctL}% / R ${occlPctR}%${m.cameraPoseDesc ? " · 機位 " + m.cameraPoseDesc : ""}`,
    threshold: "穩態≥25幀 · 可見度≥0.45 · 單腿遮擋≤65%",
    status: qualPass ? "PASS" : "WARN",
    detail: severeSingleOccl ? "遠側腿嚴重遮擋（>65%），正側面無法評估雙腿對稱性，建議轉至 30°–45° 斜側" : (qualPass ? "採樣質量達標" : "可見度偏低或樣本偏短，建議重測")
  });

  // 2. 步態對稱性 SI
  const siFail = (m.si || 0) > norm.siCutOff;
  if (siFail) riskPoints += 2;
  criteria.push({
    name: "步態對稱性 (SI)",
    value: `綜合 ${m.si}%（步時 ${m.visTimeSi ?? "--"}% / 波幅 ${m.visAmpSi ?? "--"}% · Z=${zSi}SD）`,
    threshold: `≤ ${norm.siCutOff}%`,
    status: siFail ? "FAIL" : "PASS",
    detail: siFail ? "左右步伐明顯不均，提示偏載或單側跛行 (+2分)" : "左右步伐對稱，符合同齡常模"
  });

  // 3. 微微下蹲 / 支撐屈膝基線
  const crouchDeltaAvg = Number((((m.crouchDeltaL || 0) + (m.crouchDeltaR || 0)) / 2).toFixed(1));
  if (m.crouchDetected) {
    riskPoints += 1;
    criteria.push({
      name: "微微下蹲 / 支撐屈膝基線",
      value: `基線 ${m.kneeBaseL}°/${m.kneeBaseR}° → 支撐低點 ${m.stanceMinL}°/${m.stanceMinR}°（增量 +${m.crouchDeltaL}°/+${m.crouchDeltaR}°）`,
      threshold: `增量 ≥ ${THRESHOLDS.crouchDeltaDeg}° 且 SI ≤ ${THRESHOLDS.crouchMaxSiPct}%`,
      status: "WARN",
      detail: `檢出對稱性微蹲/屈膝步態（均值抬升 +${crouchDeltaAvg}°），建議關注伸膝與股四頭肌肌力 (+1分)`
    });
  } else {
    criteria.push({
      name: "微微下蹲 / 支撐屈膝基線",
      value: `基線 ${m.kneeBaseL ?? "--"}°/${m.kneeBaseR ?? "--"}° → 支撐低點 ${m.stanceMinL ?? "--"}°/${m.stanceMinR ?? "--"}°`,
      threshold: `增量 ≥ ${THRESHOLDS.crouchDeltaDeg}° 且 SI ≤ ${THRESHOLDS.crouchMaxSiPct}%`,
      status: "PASS",
      detail: "未見對稱性微蹲屈膝異常"
    });
  }

  // 4. 雙膝活動度 ROM / 正面抬足均衡
  if (viewMode === "FRONT") {
    const liftFail = (m.liftSi || 0) > THRESHOLDS.liftSiHighRisk;
    const ratioFail = maxRom > 10 && romRatio < THRESHOLDS.frontRomRatioMin;
    if (liftFail || ratioFail) riskPoints += 2;
    criteria.push({
      name: "正面抬足與膝屈曲均衡",
      value: `鞋底離地角 左 ${m.liftAngleL}° / 右 ${m.liftAngleR}°（差 ${m.liftSi}% · 弱側 ${weakerLiftSide}）· ROM比 ${romRatio.toFixed(2)}`,
      threshold: `抬足差 ≤ ${THRESHOLDS.liftSiHighRisk}% 且 ROM比 ≥ ${THRESHOLDS.frontRomRatioMin}`,
      status: liftFail || ratioFail ? "FAIL" : "PASS",
      detail: liftFail ? `單側抬足受限（${weakerLiftSide}偏弱，+2分）` : ratioFail ? `${weakerSide}屈曲受限 (+2分)` : "雙足抬升與屈膝均衡"
    });
  } else {
    const romLow = minRom < norm.romCutOff;
    const asymFail = !highOccl && romDiff > 16;
    const kneeFail = !m.crouchDetected && (romLow || asymFail);
    if (kneeFail) riskPoints += 2;
    criteria.push({
      name: "膝關節活動度 (ROM)",
      value: `ROM 左 ${m.romL}° / 右 ${m.romR}°（差 ${romDiff.toFixed(1)}°）· 波峰 ${m.peakL ?? "--"}°/${m.peakR ?? "--"}°（Z=${zRom}SD）`,
      threshold: `最小ROM ≥ ${norm.romCutOff}° 且 ROM差 ≤ 16°`,
      status: kneeFail ? "FAIL" : "PASS",
      detail: kneeFail ? `${weakerSide}活動度不足或雙側幅值差異過大 (+2分)` : "雙膝屈伸活動度良好"
    });
  }

  // 5. 輔助判據·鞋底淨空與俯仰觀測（腳跟+腳尖）
  const maxLiftAng = Math.max(m.liftAngleL || 0, m.liftAngleR || 0);
  const minLiftAng = Math.min(m.liftAngleL || 0, m.liftAngleR || 0);
  const liftFloor = norm.liftFloorDeg ?? THRESHOLDS.liftMinClearDeg ?? 5.0;
  const soleRomL = m.soleRomL ?? 0;
  const soleRomR = m.soleRomR ?? 0;
  const minSoleRom = Math.min(soleRomL, soleRomR);
  const hasSoleRom = Math.max(soleRomL, soleRomR) > 1;
  const flatShuffle = viewMode !== "FRONT" && hasSoleRom && Math.max(soleRomL, soleRomR) < 8.0 && maxLiftAng < 8.0;

  // 系統自動決策的離地抬足判據（腳踝丟失時已由鞋跟在底層自動兜底，不強迫長者自行解讀鞋底數值）
  if (maxLiftAng > 0) {
    if (maxLiftAng < liftFloor || flatShuffle) {
      riskPoints += 1;
      criteria.push({
        name: "離地抬足高度（含鞋跟自動兜底）",
        value: `左 ${m.liftAngleL}° / 右 ${m.liftAngleR}°（差 ${m.liftSi}%）`,
        threshold: `下限 ≥ ${liftFloor}°`,
        status: "WARN",
        detail: "雙腳離地偏低，有拖步或小碎步傾向，建議走路時抬高腳步 (+1分)"
      });
    } else {
      criteria.push({
        name: "離地抬足高度（含鞋跟自動兜底）",
        value: `左 ${m.liftAngleL}° / 右 ${m.liftAngleR}°（差 ${m.liftSi}%）`,
        threshold: `下限 ≥ ${liftFloor}°`,
        status: "PASS",
        detail: "雙腳離地高度正常，未見拖步"
      });
    }
  }

  // 6. 軀幹/重心雙軌動態搖擺
  const swaySafe = norm.swayCutOff ?? 9.5;
  const swayHighLimit = norm.swayHighCutOff ?? Number((swaySafe * 1.28).toFixed(1));
  const uniSway = m.unilateralSwaySide && m.unilateralSwaySide !== "對稱";
  const swayHigh = (m.trunkDeg || 0) > swayHighLimit;
  const swayMild = !swayHigh && ((m.trunkDeg || 0) > swaySafe || uniSway);
  if (swayHigh) riskPoints += 2;
  else if (swayMild) riskPoints += 1;
  const uniText = uniSway ? ` · ${m.unilateralSwaySide}（左傾 ${m.swayLeftPeak}° / 右傾 ${m.swayRightPeak}°）` : "";
  criteria.push({
    name: "軀幹/重心動態搖擺（含單側偏傾）",
    value: `峰-峰擺幅 ${m.trunkDeg}°${m.trunkMaxDeg != null ? " · 最大 " + m.trunkMaxDeg + "°" : ""}${uniText}（Z=${zSway}SD）`,
    threshold: `安全 ≤ ${swaySafe.toFixed(1)}° · 高風險 > ${swayHighLimit.toFixed(1)}°`,
    status: swayHigh ? "FAIL" : swayMild ? "WARN" : "PASS",
    detail: swayHigh
      ? `軀幹搖擺明顯過大${uniSway ? "（" + m.unilateralSwaySide + "）" : ""}，跌倒風險高 (+2分)`
      : swayMild
        ? (uniSway ? `檢測到${m.unilateralSwaySide}（單側代償傾身傾向，+1分）` : "軀幹輕度搖擺偏大 (+1分)")
        : "軀幹與骨盆中軸平穩"
  });

  // 7. 選配 IMU 扭轉校驗（若有連線）
  if (extra.imuConnected) {
    const isSidePocket = extra.wearPos === "pocket_left" || extra.wearPos === "pocket_right";
    const r1r2 = extra.r1r2Ratio ?? 1;
    const twist = extra.twistAsymPct ?? 0;
    const twistLimit = isSidePocket ? THRESHOLDS.imuTwistHigh * 1.45 : THRESHOLDS.imuTwistHigh;
    if ((!isSidePocket && r1r2 < THRESHOLDS.imuR1R2Low) || twist > twistLimit) {
      riskPoints += 2;
      criteria.push({
        name: "IMU 扭轉/跛行校驗",
        value: `R1/R2=${r1r2} · 扭轉不對稱 ${twist}%`,
        threshold: `R1/R2 ≥ ${THRESHOLDS.imuR1R2Low} · 扭轉 ≤ ${twistLimit.toFixed(0)}%`,
        status: "FAIL",
        detail: "提示劃圈或提髖代償 (+2分)"
      });
    }
  }

  // 自動動作推斷
  let detectedAction = "正常直立對稱步行";
  if (severeSingleOccl) {
    detectedAction = `正側嚴重遮擋（${occlPctR > 65 ? "右腿" : "左腿"}不可見，無法判對稱）`;
  } else if (!qualPass) {
    detectedAction = "樣本不足/畫面不穩";
  } else if (siFail) {
    const weak = (m.romL || 0) < (m.romR || 0) ? "左腿" : "右腿";
    detectedAction = `單側步態不對稱/疑似${weak}跛行僵直`;
  } else if (swayHigh || swayMild) {
    const swayDesc = uniSway ? m.unilateralSwaySide : "軀幹搖擺";
    detectedAction = m.crouchDetected ? `微蹲伴${swayDesc}步行` : `雙腿對稱但${swayDesc}步行`;
  } else if (m.crouchDetected) {
    detectedAction = "微微下蹲·左右一致對稱步行";
  } else if (flatShuffle || (maxLiftAng > 0 && maxLiftAng < liftFloor)) {
    detectedAction = "雙側鞋底貼地/拖步傾向";
  }

  let verdictCode = "LOW_GREEN";
  let verdictLabel = `🟢 正常（${detectedAction}）`;
  if (!qualPass) {
    verdictCode = "LOW_QUALITY";
    verdictLabel = `⚪ 需重測（${detectedAction}）`;
  } else if (riskPoints >= 2) {
    verdictCode = "HIGH_RED";
    verdictLabel = `🔴 高風險（${detectedAction}）`;
  } else if (riskPoints === 1) {
    verdictCode = m.crouchDetected ? "CROUCH_YELLOW" : "MILD_YELLOW";
    verdictLabel = `🟡 輕度關注（${detectedAction}）`;
  }

  const html = criteria.map((c) => {
    const cls = c.status === "PASS" ? "pass" : c.status === "FAIL" ? "fail" : "warn-text";
    return `<span class="${cls}">● [${c.name}] ${c.value}：</span>${c.detail}`;
  }).join("<br>");

  return {
    normLabel: norm.label,
    viewMode,
    crouchDetected: Boolean(m.crouchDetected),
    crouchDeltaAvg,
    detectedAction,
    riskPoints,
    verdictCode,
    verdictLabel,
    riskLevel: verdictLabel,
    weakerSide,
    weakerLiftSide,
    liftSi: Number((m.liftSi || 0).toFixed(1)),
    romDiff: Number(romDiff.toFixed(1)),
    peakDiff: Number(peakDiff.toFixed(1)),
    zScores: { zRom, zSi, zSway },
    criteria,
    html
  };
}