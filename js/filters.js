export class MedianFilter {
  constructor(windowSize = 3) {
    this.windowSize = Math.max(1, windowSize | 0);
    this.buf = [];
  }

  filter(x) {
    this.buf.push(x);
    if (this.buf.length > this.windowSize) this.buf.shift();
    const sorted = [...this.buf].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  reset() {
    this.buf = [];
  }
}

export class OneEuroFilter {
  constructor(minCutoff = 1.0, beta = 0.05, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  alpha(cutoff, dt) {
    const tau = 1.0 / (2 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / dt);
  }

  filter(x, tMs) {
    if (this.tPrev === null || tMs - this.tPrev > 600) {
      this.xPrev = x;
      this.dxPrev = 0;
      this.tPrev = tMs;
      return x;
    }
    const dt = Math.max((tMs - this.tPrev) / 1000.0, 1e-4);
    const dx = (x - this.xPrev) / dt;
    const edx = this.dxPrev + this.alpha(this.dCutoff, dt) * (dx - this.dxPrev);
    const cutoff = this.minCutoff + this.beta * Math.abs(edx);
    const res = this.xPrev + this.alpha(cutoff, dt) * (x - this.xPrev);

    this.xPrev = res;
    this.dxPrev = edx;
    this.tPrev = tMs;
    return res;
  }

  reset() {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }
}

export class CascadeAngleFilter {
  constructor(medianWin = 3, minCutoff = 1.0, beta = 0.05) {
    this.median = new MedianFilter(medianWin);
    this.euro = new OneEuroFilter(minCutoff, beta);
  }

  filter(x, tMs) {
    return this.euro.filter(this.median.filter(x), tMs);
  }

  reset() {
    this.median.reset();
    this.euro.reset();
  }
}

export class OcclusionAwareAngleFilter {
  constructor({
    medianWin = 3,
    minCutoff = 1.0,
    beta = 0.05,
    maxDegPerSec = 360,
    maxExtrapSec = 0.25,
    velocityDecay = 0.72,
    unfreezeBlendFrames = 4
  } = {}) {
    this.median = new MedianFilter(medianWin);
    this.euro = new OneEuroFilter(minCutoff, beta);
    this.maxDegPerSec = maxDegPerSec;
    this.maxExtrapSec = maxExtrapSec;
    this.velocityDecay = velocityDecay;
    this.unfreezeBlendFrames = unfreezeBlendFrames;

    this.lastValidVal = null;
    this.lastOutVal = null;
    this.lastVelDegS = 0;
    this.lastTMs = null;
    this.occludedElapsedSec = 0;
    this.wasOccluded = false;
    this.recoveryStep = 0;
  }

  update(rawAngle, tMs, isOccluded = false) {
    const clampedRaw = Math.max(0, Math.min(145, Number.isFinite(rawAngle) ? rawAngle : 0));

    if (this.lastOutVal === null || this.lastTMs === null || tMs - this.lastTMs > 1200) {
      this.median.reset();
      this.euro.reset();
      const initVal = this.euro.filter(this.median.filter(clampedRaw), tMs);
      this.lastValidVal = initVal;
      this.lastOutVal = initVal;
      this.lastVelDegS = 0;
      this.lastTMs = tMs;
      this.occludedElapsedSec = 0;
      this.wasOccluded = isOccluded;
      this.recoveryStep = 0;
      return initVal;
    }

    const dt = Math.max(0.005, Math.min(0.12, (tMs - this.lastTMs) / 1000.0));
    this.lastTMs = tMs;

    if (isOccluded) {
      this.wasOccluded = true;
      this.occludedElapsedSec += dt;
      if (this.occludedElapsedSec <= this.maxExtrapSec) {
        this.lastVelDegS *= this.velocityDecay;
        const maxDelta = this.maxDegPerSec * 0.55 * dt;
        const step = Math.max(-maxDelta, Math.min(maxDelta, this.lastVelDegS * dt));
        this.lastOutVal = Math.max(0, Math.min(130, this.lastOutVal + step));
      } else {
        this.lastVelDegS = 0;
      }
      return this.lastOutVal;
    }

    if (this.wasOccluded) {
      this.wasOccluded = false;
      this.occludedElapsedSec = 0;
      this.recoveryStep = 1;
      this.median.reset();
    }

    const medVal = this.median.filter(clampedRaw);
    const maxStep = this.maxDegPerSec * dt;
    const delta = medVal - this.lastOutVal;
    const slewLimited =
      Math.abs(delta) > maxStep
        ? this.lastOutVal + Math.sign(delta) * maxStep
        : medVal;

    let targetVal = slewLimited;
    if (this.recoveryStep > 0) {
      const blendW = Math.min(1.0, this.recoveryStep / this.unfreezeBlendFrames);
      targetVal = this.lastOutVal + (slewLimited - this.lastOutVal) * (0.28 + 0.72 * blendW);
      this.recoveryStep = this.recoveryStep >= this.unfreezeBlendFrames ? 0 : this.recoveryStep + 1;
    }

    const filtered = this.euro.filter(targetVal, tMs);
    const instVel = (filtered - this.lastOutVal) / dt;
    this.lastVelDegS = 0.65 * this.lastVelDegS + 0.35 * Math.max(-this.maxDegPerSec, Math.min(this.maxDegPerSec, instVel));
    this.lastValidVal = filtered;
    this.lastOutVal = filtered;
    return filtered;
  }

  reset() {
    this.median.reset();
    this.euro.reset();
    this.lastValidVal = null;
    this.lastOutVal = null;
    this.lastVelDegS = 0;
    this.lastTMs = null;
    this.occludedElapsedSec = 0;
    this.wasOccluded = false;
    this.recoveryStep = 0;
  }
}

export class LandmarkSmoother {
  constructor(count = 33, minCutoff = 1.6, beta = 0.08) {
    this.xFilters = Array.from({ length: count }, () => new OneEuroFilter(minCutoff, beta));
    this.yFilters = Array.from({ length: count }, () => new OneEuroFilter(minCutoff, beta));
  }

  smooth(landmarks, tMs) {
    return landmarks.map((lm, i) => {
      if (!this.xFilters[i]) return lm;
      const vis = lm.visibility ?? 0;
      if (vis < 0.35 && this.xFilters[i].xPrev !== null) {
        return { ...lm, x: this.xFilters[i].xPrev, y: this.yFilters[i].xPrev };
      }
      return {
        ...lm,
        x: this.xFilters[i].filter(lm.x, tMs),
        y: this.yFilters[i].filter(lm.y, tMs)
      };
    });
  }

  reset() {
    this.xFilters.forEach((f) => f.reset());
    this.yFilters.forEach((f) => f.reset());
  }
}