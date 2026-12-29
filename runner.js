// Executes a plan against a treadmill driver. Ported from bridge/runner.py, same behaviour.
import { TreadmillError } from "./ftms.js";

export const State = {
  IDLE: "idle",
  COUNTDOWN: "countdown",
  RUNNING: "running",
  PAUSED: "paused",
  FINISHED: "finished",
  STOPPED: "stopped",
  ERROR: "error",
};

export const defaultConfig = () => ({
  countdownS: 10,
  maxSpeedKmh: 20,
  rampKmhPerS: 1.0,
  tickS: 1.0,
  dataWarnS: 0,   // alarm if the console sends no data for this long (0 = off)
  dataAbortS: 0,  // give up and stop if silent this long (0 = off)
  speedFactor: 1.0, // console speed = plan speed x factor, to offset a belt that runs slow
});

class StopRequested extends Error {}

export const realClock = () => performance.now() / 1000;
export const realSleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

export class Runner {
  // tm: driver with speedRange {min,max}, inclineRange {min,max}, onTelemetry, and async
  //     start/stop/pause/setSpeed/setIncline.
  constructor(tm, cfg = {}, { clock = realClock, sleep = realSleep } = {}) {
    this.tm = tm;
    this.cfg = { ...defaultConfig(), ...cfg };
    this.clock = clock;
    this.sleep = sleep;
    this.state = State.IDLE;
    this.error = null;
    this.plan = null;
    this.notes = [];
    this.idx = 0;
    this.stepEnd = 0;
    this.doneS = 0;
    this.targetSpeed = 0;
    this.planSpeed = 0;
    this.targetIncline = 0;
    this.curSpeed = 0;
    this.stopFlag = false;
    this.pausedFlag = false;
    this.telemetry = {};
    this.lastData = this.clock();
    this.dataAlarm = false;
    this.onAlarm = null; // (text) => void, called each tick while the console is silent
    tm.onTelemetry = (d) => {
      this.lastData = this.clock();
      this.telemetry = { ...this.telemetry, ...d };
    };
  }

  async stop() {
    this.stopFlag = true;
    try {
      await this.tm.stop();
    } catch (e) {
      this.notes.push(`stop command failed: ${e.message || e}`);
    }
  }
  pause() {
    if (this.state === State.RUNNING) this.pausedFlag = true;
  }
  resume() {
    if (this.state === State.PAUSED) this.pausedFlag = false;
  }

  status() {
    const plan = this.plan;
    const step = plan && this.idx < plan.steps.length ? plan.steps[this.idx] : null;
    const running = this.state === State.RUNNING && this.stepEnd > 0;
    const remaining = running ? Math.max(0, this.stepEnd - this.clock()) : null;
    let elapsed = this.doneS;
    if (step && remaining !== null) elapsed += step.duration_s - remaining;
    return {
      state: this.state,
      plan: plan ? plan.name : null,
      stepIndex: this.idx,
      stepCount: plan ? plan.steps.length : 0,
      stepName: step ? step.name : null,
      stepRemainingS: remaining,
      elapsedS: Math.round(elapsed * 10) / 10,
      totalS: plan ? plan.total_s ?? plan.steps.reduce((a, s) => a + s.duration_s, 0) : 0,
      targetSpeedKmh: this.targetSpeed,
      planSpeedKmh: this.planSpeed,
      targetInclinePct: this.targetIncline,
      telemetry: this.telemetry,
      notes: this.notes,
      error: this.error,
    };
  }

  limits() {
    const { min: loS, max: hiS } = this.tm.speedRange;
    const { min: loI, max: hiI } = this.tm.inclineRange;
    return { loS, hiS: Math.min(hiS, this.cfg.maxSpeedKmh), loI, hiI };
  }

  clamped(step) {
    const { loS, hiS, loI, hiI } = this.limits();
    const want = Math.round(step.speed_kmh * this.cfg.speedFactor * 100) / 100;
    const speed = Math.min(Math.max(want, loS), hiS);
    const incline = Math.min(Math.max(step.incline_pct, loI), hiI);
    if (speed !== want) this.notes.push(`${step.name}: speed ${want} clamped to ${speed}`);
    if (incline !== step.incline_pct) this.notes.push(`${step.name}: incline ${step.incline_pct} clamped to ${incline}`);
    return { ...step, plan_speed_kmh: step.speed_kmh, speed_kmh: speed, incline_pct: incline };
  }

  async tick(dt) {
    const began = this.clock();
    await this.sleep(dt);
    const gap = this.clock() - began;
    if (gap > dt + 3) {
      this.notes.push(
        `app was frozen for ${Math.round(gap)}s (phone locked or app in the background); no commands went out during that time`
      );
      this.lastData = this.clock(); // data could not arrive while the app was frozen
    }
    if (this.stopFlag) throw new StopRequested();
    this.checkData();
    if (this.pausedFlag) {
      const began2 = this.clock();
      this.state = State.PAUSED;
      await this.tm.pause();
      while (this.pausedFlag && !this.stopFlag) await this.sleep(0.25);
      if (this.stopFlag) throw new StopRequested();
      await this.tm.start();
      await this.waitForBelt();
      this.stepEnd += this.clock() - began2; // paused time does not count
      this.state = State.RUNNING;
    }
  }

  // The console normally reports once a second. Silence means it has stopped responding.
  checkData() {
    const { dataWarnS, dataAbortS } = this.cfg;
    if (!dataAbortS || this.state !== State.RUNNING) return;
    const silent = this.clock() - this.lastData;
    if (silent > dataAbortS) {
      throw new TreadmillError(`the console stopped reporting data ${Math.round(silent)}s ago, so control is lost`);
    }
    if (dataWarnS && silent > dataWarnS) {
      if (!this.dataAlarm) {
        this.dataAlarm = true;
        this.notes.push(`No data from the console for ${Math.round(silent)}s. It may have frozen. Be ready to press STOP on the console.`);
      }
      if (this.onAlarm) this.onAlarm("console silent");
    } else {
      this.dataAlarm = false;
    }
  }

  // After a start command, send nothing until the belt is actually moving.
  async waitForBelt(timeout = 20) {
    let waited = 0;
    while (!((this.telemetry.speed_kmh || 0) > 0)) {
      if (this.stopFlag) throw new StopRequested();
      if (waited >= timeout) throw new TreadmillError("the belt did not start moving after the start command");
      await this.sleep(0.5);
      waited += 0.5;
    }
    await this.sleep(1.0);
  }

  async rampTo(target) {
    const actual = this.telemetry.speed_kmh;
    if (actual) this.curSpeed = Math.round(actual * 100) / 100; // respect manual changes on the console
    const maxd = this.cfg.rampKmhPerS * this.cfg.tickS;
    while (Math.abs(target - this.curSpeed) > 1e-6) {
      const delta = Math.max(-maxd, Math.min(maxd, target - this.curSpeed));
      this.curSpeed = Math.round((this.curSpeed + delta) * 100) / 100;
      await this.tm.setSpeed(this.curSpeed);
      await this.tick(this.cfg.tickS);
    }
  }

  async run(plan) {
    this.plan = plan;
    this.error = null;
    this.notes = [];
    this.stopFlag = this.pausedFlag = false;
    this.stepEnd = 0;
    this.doneS = 0;
    this.idx = 0;
    const steps = plan.steps.map((s) => this.clamped(s));
    let started = false;
    try {
      this.state = State.COUNTDOWN;
      for (let i = 0; i < this.cfg.countdownS; i++) {
        await this.sleep(1);
        if (this.stopFlag) throw new StopRequested();
      }
      await this.tm.start();
      started = true;
      await this.waitForBelt();
      this.state = State.RUNNING;
      this.curSpeed = this.telemetry.speed_kmh || this.limits().loS;
      for (this.idx = 0; this.idx < steps.length; this.idx++) {
        const step = steps[this.idx];
        this.targetSpeed = step.speed_kmh;
        this.planSpeed = step.plan_speed_kmh;
        this.targetIncline = step.incline_pct;
        this.stepEnd = this.clock() + step.duration_s;
        const now = this.telemetry.incline_pct;
        if (now === undefined || Math.abs(now - step.incline_pct) > 0.05) {
          await this.tm.setIncline(step.incline_pct);
          await this.sleep(0.3);
        }
        await this.rampTo(step.speed_kmh);
        for (;;) {
          const left = this.stepEnd - this.clock();
          if (left <= 1e-6) break;
          await this.tick(Math.min(this.cfg.tickS, left));
        }
        this.doneS += step.duration_s;
      }
      this.idx = steps.length;
      await this.tm.stop();
      this.state = State.FINISHED;
    } catch (e) {
      if (e instanceof StopRequested) {
        this.state = State.STOPPED;
      } else {
        this.state = State.ERROR;
        this.error = e.message || String(e);
      }
    } finally {
      if (started && this.state !== State.FINISHED) await this.forceStop();
    }
  }

  async forceStop(attempts = 3) {
    for (let i = 0; i < attempts; i++) {
      try {
        await this.tm.stop();
        return;
      } catch (e) {
        this.notes.push(`stop attempt ${i + 1} failed: ${e.message || e}`);
        await this.sleep(1);
      }
    }
    this.notes.push("BELT MAY STILL BE RUNNING. Press STOP on the console or pull the safety key.");
  }
}

// A treadmill that records commands, for tests and the on-screen demo mode.
export class SimTreadmill {
  constructor({ speedRange = { min: 0.8, max: 20 }, inclineRange = { min: 0, max: 15 } } = {}) {
    this.speedRange = speedRange;
    this.inclineRange = inclineRange;
    this.onTelemetry = null;
    this.log = [];
    this.speed = 0;
    this.incline = 0;
  }
  _rec(cmd, value = null) {
    this.log.push([cmd, value]);
    if (this.onTelemetry) this.onTelemetry({ speed_kmh: this.speed, incline_pct: this.incline });
  }
  async connect() { this._rec("connect"); }
  async disconnect() { this._rec("disconnect"); }
  async start() { this.speed = this.speedRange.min; this._rec("start"); }
  async stop() { this.speed = 0; this._rec("stop"); }
  async pause() { this._rec("pause"); }
  async setSpeed(v) { this.speed = v; this._rec("speed", v); }
  async setIncline(v) { this.incline = v; this._rec("incline", v); }
}
