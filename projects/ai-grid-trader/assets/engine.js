/*
 * AI Grid Trader: the model (no DOM, no charts).
 *
 * Everything that decides and scores battery trades lives here, as one self-contained factory
 * function. The same code runs:
 *   - in the page (window.GridEngine),
 *   - in a background Web Worker for the full-year simulation (built from createEngine's source,
 *     so it also works when the page is opened straight from disk), and
 *   - in Node for the automated tests (module.exports).
 *
 * Reward per 15-minute step = arbitrage cash − battery wear − penalty for starting a new trade run.
 * The AI's decision table comes from exact Bellman backups over (time, state of charge, mode): the
 * answer a fully trained Q-learning agent converges to.
 */
function createEngine() {
  "use strict";

  const STEPS_PER_HOUR = 4;
  const DT = 1 / STEPS_PER_HOUR;          // hours per interval
  const STEPS_PER_DAY = 24 * STEPS_PER_HOUR;
  const N = 2 * STEPS_PER_DAY;            // the interactive view: 48 hours = 192 steps
  const NEG = -1e12;                      // value of an impossible state
  const IDLE = 0, CHARGE = 1, DISCHARGE = 2;
  const BASE_PRICE = 42;                  // $/MWh off-peak level for simulated markets
  const DAY_MS = 864e5, STEP_MS = DT * 3600e3;

  const mean = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / a.length; };
  const std = (a) => { const m = mean(a); let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - m) ** 2; return Math.sqrt(s / a.length); };

  // ---------------------------------------------------------------------------- dates
  // Timestamps are "market local time" handled as naive UTC, so a viewer's time zone never shifts them.
  const pad = (n) => String(n).padStart(2, "0");
  function parseNaive(s) {
    const [d, t = "00:00"] = s.split(" ");
    const [Y, M, D] = d.split("-").map(Number);
    const [h, mi] = t.split(":").map(Number);
    return Date.UTC(Y, M - 1, D, h, mi);
  }
  function fmtNaive(ms) {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }
  function todayMs() { const n = new Date(); return Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()); }

  // ---------------------------------------------------------------------------- randomness
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gaussian(rng) {
    let u = 0;
    while (u === 0) u = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
  }
  const bump = (h, center, width, height) => height * Math.exp(-0.5 * ((h - center) / width) ** 2);

  // ---------------------------------------------------------------------------- simulated market
  // "Duck curve": morning + evening peaks, midday solar dip, AR(1) noise, evening spikes.
  function generateMarket(m) {
    const rng = mulberry32(m.seed);
    const day2Scale = 0.9 + 0.3 * rng();
    const price = new Float64Array(N);
    const eveningIdx = [];
    let noise = 0;
    for (let t = 0; t < N; t++) {
      const hod = (t * DT) % 24;
      let shape = BASE_PRICE
        + bump(hod, 8, 1.6, m.morning)
        + bump(hod, 19, 2.0, m.evening)
        - bump(hod, 13, 2.4, m.solar)
        - bump(hod, 3.5, 2.2, 12);
      if (t * DT >= 24) shape *= day2Scale;
      noise = t === 0 ? 0 : 0.8 * noise + m.volatility * gaussian(rng);
      price[t] = shape + noise;
      if (hod >= 17 && hod <= 21) eveningIdx.push(t);
    }
    const count = m.spikes[0] + Math.floor(rng() * (m.spikes[1] - m.spikes[0] + 1));
    for (let k = 0; k < count; k++) {
      const start = eveningIdx[Math.floor(rng() * eveningIdx.length)];
      const len = 2 + Math.floor(rng() * 3);
      const size = m.spikeSize[0] + rng() * (m.spikeSize[1] - m.spikeSize[0]);
      for (let t = start; t < Math.min(N, start + len); t++) price[t] += size;
    }
    for (let t = 0; t < N; t++) price[t] = Math.max(price[t], -25);
    return price;
  }

  // ---------------------------------------------------------------------------- battery grid
  // State of charge on a grid where full power for one interval is a whole number of steps.
  function socGrid(b) {
    const eMax = Math.min(b.pw * DT, b.cap);
    const J = Math.max(1, Math.round(eMax / (b.cap / 100)));
    const delta = eMax / J;
    const S = Math.floor(b.cap / delta + 1e-9) + 1;
    const lo = Math.max(0, Math.ceil((b.lo / 100) * b.cap / delta - 1e-9));
    let hi = Math.min(S - 1, Math.floor((b.hi / 100) * b.cap / delta + 1e-9));
    if (hi <= lo) hi = Math.min(S - 1, lo + 1);
    const startPct = Math.min(Math.max(50, b.lo), b.hi);
    const s0 = Math.min(hi, Math.max(lo, Math.round((startPct / 100) * b.cap / delta)));
    return { delta, S, J, lo, hi, s0 };
  }

  // ---------------------------------------------------------------------------- battery ageing (NREL's LFP model)
  // How fast the cells lose capacity, from NREL's model of a large-format LFP–graphite cell (over
  // 250 Ah, the kind grid batteries use), fitted to lab ageing tests: BLAST-Lite (Gasper, NREL;
  // github.com/NatLabRockies/BLAST-Lite, model lfp_gr_250AhPrismatic_2019; test data doi.org/10.1016/j.est.2023.109042).
  // Capacity lost = calendar ageing + cycling ageing:
  //   calendar  k_cal · days^0.526: faster when warm, and when the cells sit charged (through the
  //             graphite electrode's potential, which falls as the cell fills)
  //   cycling   k_cyc · cycles^0.828 (equivalent full cycles): faster for deeper cycles and higher
  //             average charge/discharge rates, and it depends on temperature too
  // Both are updated day by day, as BLAST-Lite does (it updates at most once a day, or every full cycle).
  // Packs age faster than single cells; NREL's rule of thumb is a 20–30% shorter life, so the fade
  // here is PACK_FADE times the cell's. Used when b.wm === "nrel" (b.temp: cell temperature, °C).
  const LFP = { p1: 8.37e4, p2: -5.21e3, p3: -3.56e3, pcal: 0.526, p4: 4.38e-8, p5: 1.55e-8, p6: 1.68e-7, p7: 2.19e3, p8: 1.55e5, pcyc: 0.828 };
  const PACK_FADE = 1.25;
  const kelvin = (c) => c + 273.15;
  // The graphite electrode's potential (V) at a state of charge 0..1 (Safari & Delacourt 2011, as in BLAST-Lite).
  function anodePotential(soc) {
    const x = 8.5e-3 + soc * (0.78 - 8.5e-3);
    return 0.6379 + 0.5416 * Math.exp(-305.5309 * x) + 0.044 * Math.tanh(-(x - 0.1958) / 0.1088)
      - 0.1978 * Math.tanh((x - 1.0571) / 0.0854) - 0.6875 * Math.tanh((x + 0.0117) / 0.0529)
      - 0.0175 * Math.tanh((x - 0.5692) / 0.0875);
  }
  const kCal = (soc, TK) => LFP.p1 * Math.exp(LFP.p2 / TK) * Math.exp((LFP.p3 * anodePotential(soc)) / TK);
  const kCyc = (dod, crate, TK) => (LFP.p4 + LFP.p5 * dod + LFP.p6 * crate) * (Math.exp(LFP.p7 / TK) + Math.exp(-LFP.p8 / TK));
  // BLAST-Lite's power-law state, y = k·x^p updated in steps: the change in y over dx.
  function powerStep(y, dx, k, p) {
    if (!(dx > 0) || !(k > 0)) return 0;
    return y === 0 ? k * Math.pow(dx, p) : k * p * Math.pow(y / k, (p - 1) / p) * dx;
  }

  // Each day's stressors from a charge path (MWh after each 15-minute step, starting at `start` MWh):
  // equivalent full cycles, depth (highest minus lowest charge), average charge/discharge rate (C,
  // counting only steps at 0.01 C or more, as BLAST-Lite does) and the calendar rate at tempC
  // (averaged over the day). Four numbers per whole day.
  function ageingDays(soc, start, cap, tempC) {
    const days = Math.floor(soc.length / STEPS_PER_DAY), TK = kelvin(tempC), out = new Float64Array(days * 4);
    let prev = start / cap;
    for (let d = 0; d < days; d++) {
      let thr = 0, moved = 0, lo = prev, hi = prev, kc = kCal(prev, TK) / 2;
      for (let k = 0; k < STEPS_PER_DAY; k++) {
        const x = soc[d * STEPS_PER_DAY + k] / cap, dx = Math.abs(x - prev);
        thr += dx;
        if (dx / DT >= 0.01) moved += dx;
        if (x < lo) lo = x;
        if (x > hi) hi = x;
        kc += kCal(x, TK) * (k === STEPS_PER_DAY - 1 ? 0.5 : 1);
        prev = x;
      }
      out[d * 4] = thr / 2;
      out[d * 4 + 1] = hi - lo;
      out[d * 4 + 2] = moved / 24;
      out[d * 4 + 3] = kc / STEPS_PER_DAY;
    }
    return out;
  }

  // Capacity of new cells (1 = as new) at the end of each of `years` years of the operation that
  // ageingDays summarised (repeated to fill each 365-day year). The same swings in charge level move
  // less energy as the cells fade (BLAST-Lite with is_conserve_energy_throughput=False), matching
  // the lifetime model, where trading revenue falls with battery health.
  function ageCurve(days, years, tempC, scale = PACK_FADE) {
    const n = days.length / 4, TK = kelvin(tempC), out = new Float64Array(years + 1);
    out[0] = 1;
    let qt = 0, qc = 0, i = 0;
    for (let y = 1; y <= years; y++) {
      for (let d = 0; d < 365; d++, i = (i + 1) % n) {
        const q = 1 - qt - qc;
        const dqt = scale * powerStep(qt, 1, days[i * 4 + 3], LFP.pcal);
        const dqc = scale * powerStep(qc, days[i * 4] * q, kCyc(days[i * 4 + 1], days[i * 4 + 2] * q, TK), LFP.pcyc);
        qt += dqt; qc += dqc;
      }
      out[y] = 1 - qt - qc;
    }
    return out;
  }

  // Full cycles over the charge window (b.lo..b.hi), about one a day, until cycling alone has cost
  // 20% of capacity: the cycle life the agent's wear price per cycle is based on.
  function cycleLife(b) {
    const k = PACK_FADE * kCyc((b.hi - b.lo) / 100, 1 / 12, kelvin(b.temp));
    return Math.pow(0.2 / k, 1 / LFP.pcyc);
  }

  // The price of calendar ageing at each charge level of grid g, per 15-minute step: the extra ageing
  // from holding charge above the lowest allowed level, at its average rate over the project life
  // (b.life years; calendar ageing slows as cells age), valued at the cost of new cells (b.aug per
  // kWh). null unless b.wm === "nrel".
  const holdCache = { key: "", hc: null };
  function holdCosts(b, g) {
    if (b.wm !== "nrel") return null;
    const key = [b.temp, b.aug, b.life, b.cap, g.S, g.delta, g.lo].join("|");
    if (holdCache.key !== key) {
      const TK = kelvin(b.temp), lifeDays = 365 * (b.life || 15);
      const perStep = (PACK_FADE * Math.pow(lifeDays, LFP.pcal - 1) * b.cap * 1000 * b.aug) / STEPS_PER_DAY;
      const base = kCal((g.lo * g.delta) / b.cap, TK), hc = new Float64Array(g.S);
      for (let s = 0; s < g.S; s++) hc[s] = Math.max(0, kCal((s * g.delta) / b.cap, TK) - base) * perStep;
      holdCache.key = key;
      holdCache.hc = hc;
    }
    return holdCache.hc;
  }
  // Charges each charge level its holding cost for one step (values of the states a step ends in).
  function chargeHolding(V, hc, lo, hi) {
    for (let s = lo; s <= hi; s++) { const h = hc[s]; V[s * 3] -= h; V[s * 3 + 1] -= h; V[s * 3 + 2] -= h; }
  }

  // ---------------------------------------------------------------------------- the AI agent
  // Backward induction over (time, SOC, mode). Returns the optimal action (signed grid steps,
  // at most ±100 so it fits in Int8) for the first `keepSteps` steps. Energy above the starting
  // charge level at the end is worth `terminalPrice` per MWh. By default the plan must end at or
  // above the starting level; with `softEnd` it may end lower, and the shortfall is charged at
  // the same price (used for intermediate plans of a rolling horizon).
  // Working buffers are reused between calls: a year of hourly re-planning calls solve() ~9,000
  // times, and allocating fresh typed arrays each time makes the garbage collector the bottleneck.
  // (A returned short policy is therefore only valid until the next solve() call.)
  let work = null;
  function buffers(S, J, policyLen) {
    if (!work || work.S !== S || work.J !== J) {
      work = { S, J, V: new Float64Array(S * 3), Vn: new Float64Array(S * 3), rc: new Float64Array(J + 1),
               rd: new Float64Array(J + 1), policy: new Int8Array(0) };
    }
    if (policyLen > 1 << 20) return { ...work, policy: new Int8Array(policyLen) };   // big one-off plans
    if (work.policy.length < policyLen) work.policy = new Int8Array(policyLen);
    return work;
  }

  // One Bellman backup (one time step) over every charge level and mode. Kept as its own small
  // function so the JavaScript engine optimises it once, instead of repeatedly re-optimising a
  // loop inside solve() (that alone made the full-year simulation about 3× slower).
  function backup(V, Vn, rc, rd, lo, hi, J, frag, policy, base) {
    Vn.fill(NEG);
    for (let s = lo; s <= hi; s++) {
      const hold = V[s * 3];                                    // stay: next mode is hold
      let bestC = NEG, jC = 0;
      const maxC = Math.min(J, hi - s);
      for (let j = 1; j <= maxC; j++) { const q = rc[j] + V[(s + j) * 3 + 1]; if (q > bestC) { bestC = q; jC = j; } }
      let bestD = NEG, jD = 0;
      const maxD = Math.min(J, s - lo);
      for (let j = 1; j <= maxD; j++) { const q = rd[j] + V[(s - j) * 3 + 2]; if (q > bestD) { bestD = q; jD = -j; } }
      // Starting a new charge/discharge run (from a different mode) pays the micro-cycling penalty.
      for (let m = 0; m < 3; m++) {
        let best = hold, act = 0;
        const qC = bestC - (m === 1 ? 0 : frag);
        if (jC && qC > best) { best = qC; act = jC; }
        const qD = bestD - (m === 2 ? 0 : frag);
        if (jD && qD > best) { best = qD; act = jD; }
        Vn[s * 3 + m] = best;
        if (base >= 0) policy[base + s * 3 + m] = act;
      }
    }
  }

  // Charging cost for `need` MWh drawn at price p when `free` MWh of clipped solar is on hand.
  // Clipped solar (energy the solar inverter can't export) is free; at negative prices the grid pays
  // the battery to charge, which beats free solar, so it takes grid energy instead.
  const chargeCost = (p, need, free) => (p < 0 || free <= 0 ? p * need : p * Math.max(0, need - free));

  // `free` (optional): MWh of clipped solar available to the battery in each step, aligned with prices.
  function solve(prices, b, g, terminalPrice, keepSteps, softEnd, free) {
    const T = prices.length, S = g.S, J = g.J;
    const eta = Math.sqrt(b.eff / 100);
    const wearPerMWh = b.wear / (2 * b.cap);
    const hc = holdCosts(b, g);
    const keep = Math.min(T, keepSteps == null ? T : keepSteps);
    const buf = buffers(S, J, keep * S * 3);
    const { rc, rd, policy } = buf;
    let V = buf.V.fill(NEG), Vn = buf.Vn;
    for (let s = softEnd ? g.lo : Math.max(g.lo, g.s0); s <= g.hi; s++) {
      const v = (s - g.s0) * g.delta * terminalPrice;
      V[s * 3] = V[s * 3 + 1] = V[s * 3 + 2] = v;
    }
    for (let t = T - 1; t >= 0; t--) {
      const p = prices[t], f = free ? free[t] : 0;
      for (let j = 1; j <= J; j++) {
        const e = j * g.delta;
        rc[j] = -chargeCost(p, e / eta, f) - e * wearPerMWh;   // pay to charge, plus wear
        rd[j] = p * e * eta - e * wearPerMWh;                  // paid to discharge, minus wear
      }
      if (hc) chargeHolding(V, hc, g.lo, g.hi);                 // calendar ageing at the level reached
      backup(V, Vn, rc, rd, g.lo, g.hi, J, b.frag, policy, t < keep ? t * S * 3 : -1);
      const tmp = V; V = Vn; Vn = tmp;
    }
    return { policy, S };
  }

  // Execute `steps` decisions of a plan from (s, m), writing into moves/soc at `offset`.
  function rollout(plan, g, steps, s, m, moves, soc, offset) {
    for (let k = 0; k < steps; k++) {
      const j = plan.policy[(k * plan.S + s) * 3 + m];
      s += j;
      m = j > 0 ? CHARGE : j < 0 ? DISCHARGE : IDLE;
      moves[offset + k] = j * g.delta;
      soc[offset + k] = s * g.delta;
    }
    return { s, m };
  }

  // Perfect hindsight: plans on the actual prices (theoretical maximum for this window).
  function hindsightAgent(prices, b, g, meanP, free) {
    const T = prices.length;
    const moves = new Float64Array(T), soc = new Float64Array(T);
    rollout(solve(prices, b, g, meanP, T, false, free), g, T, g.s0, IDLE, moves, soc, 0);
    return { moves, soc };
  }

  // Centred 3-hour moving average (what a forecast can see: no short spikes).
  function smooth3h(prices) {
    const T = prices.length, out = new Float64Array(T);
    for (let t = 0; t < T; t++) {
      let sum = 0, n = 0;
      for (let k = Math.max(0, t - 6); k <= Math.min(T - 1, t + 6); k++) { sum += prices[k]; n++; }
      out[t] = sum / n;
    }
    return out;
  }

  // A price forecast issued at step `tau` for steps tau..end. Only the current interval is known.
  // Beyond that it (a) misses short spikes: follows a 3-hour average of the actual price, (b) pulls
  // peaks and dips toward the average as lead time grows, and (c) carries correlated random error.
  // At 0% error it equals the actual prices.
  function forecastAt(prices, smooth, tau, errPct, scale, meanP, seed) {
    const T = prices.length - tau, out = new Float64Array(T);
    const rng = mulberry32((Math.imul(seed + 1, 2654435761) ^ Math.imul(tau + 7, 40503)) >>> 0);
    const sigma = (errPct / 100) * scale;
    const pull = Math.min(0.75, errPct / 40);
    const blur = Math.min(1, errPct / 10);
    let e = gaussian(rng);
    for (let k = 0; k < T; k++) {
      const p = prices[tau + k];
      if (k === 0) { out[0] = p; continue; }
      e = 0.9 * e + 0.4359 * gaussian(rng);                    // unit-variance AR(1) error
      const L = k * DT;
      const shape = p + blur * Math.min(1, L / 2) * (smooth[tau + k] - p);
      out[k] = shape + pull * Math.min(1, L / 24) * (meanP - shape) + sigma * Math.min(1, Math.sqrt((L + 0.5) / 6)) * e;
    }
    return out;
  }

  // The hourly forecasts in assets/data/forecast-<market>.js: base64 of little-endian int16, x scale.
  function decodeForecast(info) {
    const bin = atob(info.data), out = new Float32Array(bin.length / 2);
    for (let i = 0; i < out.length; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      out[i] = (v >= 32768 ? v - 65536 : v) / info.scale;
    }
    return out;
  }

  // A trained model's forecasts (forecast/ in this repository): `hourly` holds, for every hour of
  // the year, the model's 24 hourly prices issued at the start of that hour, from what was known
  // then (earlier prices, and the operator's published forecasts). Returns forecast(from, length) for quarter-hour steps: each hour's forecast plus the
  // usual shape within the hour (each quarter-hour's average gap to its hour's mean over the
  // previous 7 days, all before `from`). Beyond 24 hours, the forecast for the same hour a day
  // earlier in the window is repeated. `from` must be on the hour.
  function modelForecast(prices, hourly) {
    const hours = hourly.length / 24;
    return (from, length) => {
      const i = Math.min(hours - 1, Math.floor(from / STEPS_PER_HOUR)), out = new Float64Array(length);
      for (let k = 0; k < length; k++) {
        const t = from + k;
        let shape = 0, n = 0;
        for (let d = 1; n < 7; d++) {                     // the 7 latest days before `from`
          const s = t - d * STEPS_PER_DAY;
          if (s >= from) continue;
          if (s < 0) break;
          const h0 = s - (s % STEPS_PER_HOUR);
          let hm = 0;
          for (let q = 0; q < STEPS_PER_HOUR; q++) hm += prices[h0 + q];
          shape += prices[s] - hm / STEPS_PER_HOUR; n++;
        }
        const ahead = Math.floor(k / STEPS_PER_HOUR) % 24;
        out[k] = hourly[i * 24 + ahead] + (n ? shape / n : 0);
      }
      return out;
    };
  }

  // Realistic agent for the 48-hour view: re-plans every hour on the latest forecast, executes the
  // next hour. Every hourly plan (its forecast and intended trades) is kept, so any trade can be
  // explained later from what the agent believed at the time. (Solar output is treated as known.)
  function forecastAgent(prices, b, g, errPct, seed, meanP, free, forecastFn) {
    const T = prices.length;
    const moves = new Float64Array(T), soc = new Float64Array(T);
    const scale = std(prices) + 0.5 * Math.abs(meanP);
    const smooth = smooth3h(prices);
    const plans = [];
    let s = g.s0, m = IDLE;
    for (let tau = 0; tau < T; tau += STEPS_PER_HOUR) {
      const f = forecastFn ? forecastFn(tau, T - tau) : forecastAt(prices, smooth, tau, errPct, scale, meanP, seed);
      const plan = solve(f, b, g, meanP, T - tau, false, free ? free.subarray(tau) : null);
      const planned = new Float64Array(T - tau), plannedSoc = new Float64Array(T - tau);
      rollout(plan, g, T - tau, s, m, planned, plannedSoc, 0);
      plans.push({ tau, forecast: f, moves: planned });
      ({ s, m } = rollout(plan, g, Math.min(STEPS_PER_HOUR, T - tau), s, m, moves, soc, tau));
    }
    return { moves, soc, forecast: plans[0].forecast, plans };
  }

  // ---------------------------------------------------------------------------- grid services, chosen hourly
  // Power held back for grid services can't be traded. It is paid the service price for every hour
  // it is held, and the battery must keep enough energy, and enough room, to deliver it in either
  // direction for as long as the market requires. For every block of hours (one hour, or the four of
  // Germany's FCR) the agent holds back one of a few levels: none, part or all of its power, and
  // plans its trades around that. Settings (sv):
  //   prices        service price per MW per hour, for every hour of the year from its first hour
  //   offset        the hour of `prices` at which the prices being traded start (a 48-hour window)
  //   hours         energy needed per MW held, in each direction (the market's required duration)
  //   block         hours per block
  //   gate          hours before a day starts when all its blocks are committed (day-ahead markets);
  //                 0: each block is decided as it starts (real-time markets)
  //   availability  share of the hours held that is paid (the rest: outages, failed tests)
  //   days          the service-price forecast: the same hour's average over this many past days
  //   fallback      the forecast before there is any history
  //   fixed         hold this level (an index into serviceLevels) every hour instead of choosing
  //   oracle        plan on the actual service prices (a diagnostic: what the forecast costs)
  const svcSettings = (o, offset) => (o && o.prices
    ? { hours: 0.5, block: 1, gate: 0, availability: 0.95, days: 7, fallback: 0, fixed: null, oracle: false, ...o, offset: offset || 0 } : null);

  // The grid service each real market's battery sells, and its rules: energy needed per MW held, in
  // each direction (hours); hours per block; when blocks are committed (gate: hours before the day).
  const SERVICE_RULES = {
    caiso: { hours: 1, block: 1, gate: 14 },     // regulation, day-ahead: 60 minutes of energy; bids close 10:00 the day before
    ercot: { hours: 0.5, block: 1, gate: 14 },   // regulation: 30 minutes (NPRR 1282); day-ahead market closes 10:00
    de: { hours: 0.25, block: 4, gate: 16 },     // FCR: 15 minutes; auctioned at 08:00 the day before, in 4-hour blocks
    sa: { hours: 1 / 6, block: 1, gate: 0 },     // contingency FCAS: up to 10 minutes; co-optimised in real time
    other: { hours: 0.5, block: 1, gate: 0 },    // simulated markets and uploads
  };

  // An hourly series in assets/data (services-<market>.js): base64 of little-endian float32.
  function decodeSeries(info) {
    const bin = atob(info.data), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  }

  // The levels a battery can hold back: whole charge-grid steps of power, at most five levels, each
  // with the charge window that leaves enough energy and room to deliver it.
  function serviceLevels(g, sv) {
    const n = g.J <= 6 ? g.J : 4, out = [];
    for (let i = 0; i <= n; i++) {
      const rho = Math.round((i * g.J) / n);
      if (out.length && out[out.length - 1].rho === rho) continue;
      const need = Math.ceil(rho * sv.hours * STEPS_PER_HOUR - 1e-9);   // grid steps of energy each way
      if (g.lo + need > g.hi - need) break;
      out.push({ rho, J: g.J - rho, lo: g.lo + need, hi: g.hi - need, mw: (rho * g.delta) / DT });
    }
    return out;
  }

  // Forecast of the service price for absolute hour `h`, made at absolute hour `now`: the same hour's
  // average over the past `days` days. Day-ahead markets already know today's prices.
  function svcForecast(sv, now, h) {
    if (sv.oracle) return sv.prices[h];
    const day = Math.floor(now / 24) + (sv.gate > 0 ? 1 : 0), hod = h % 24;
    let sum = 0, n = 0;
    for (let d = 1; d <= sv.days; d++) {
      const k = (day - d) * 24 + hod;
      if (k < 0) break;
      sum += sv.prices[k]; n++;
    }
    return n ? sum / n : sv.fallback;
  }

  // The blocks of hours h0..h1 (relative to the prices being traded): where each starts (in steps from
  // h0), which levels are allowed (only the committed one, once a block is committed) and what each
  // level would earn there at `price(hour)`.
  function servicePlan(sv, levels, h0, h1, committed, price) {
    const L = levels.length, every = sv.fixed != null ? [Math.min(sv.fixed, L - 1)] : levels.map((_, k) => k);
    const starts = [], allowed = [], rev = [];
    for (let h = h0; h < h1;) {
      const z = Math.min(h1, h + sv.block - ((sv.offset + h) % sv.block));
      starts.push((h - h0) * STEPS_PER_HOUR);
      const c = committed ? committed[h] : -1;
      allowed.push(c >= 0 ? [c] : every);
      let p = 0;
      for (let hh = h; hh < z; hh++) p += price(hh);
      for (let k = 0; k < L; k++) rev.push(levels[k].mw * p * sv.availability);
      h = z;
    }
    return { starts, allowed, rev, L };
  }

  // Working buffers, reused like solve()'s.
  const sbuf = { W: 0, J: 0, A: null, B: null, rc: null, rd: null, pol: new Int8Array(0), values: new Float64Array(0), choice: new Int8Array(0) };
  function svcBuffers(W, J) {
    if (sbuf.W !== W || sbuf.J !== J) {
      Object.assign(sbuf, { W, J, A: new Float64Array(W), B: new Float64Array(W), rc: new Float64Array(J + 1), rd: new Float64Array(J + 1) });
    }
    return sbuf;
  }

  // Backward induction through one block at level `lv`, from the values at its end. With `keep`, the
  // block's decisions are written to sbuf.pol. Returns the values at its start (a work buffer).
  function blockBackup(prices, free, from, to, lv, Vend, b, g, eta, wear, keep, hc) {
    const W = g.S * 3, buf = svcBuffers(W, g.J);
    if (keep && buf.pol.length < (to - from) * W) buf.pol = new Int8Array((to - from) * W);
    let X = buf.A, Y = buf.B;
    X.set(Vend);
    for (let t = to - 1; t >= from; t--) {
      const p = prices[t], f = free ? free[t] : 0;
      for (let j = 1; j <= lv.J; j++) {
        const e = j * g.delta;
        buf.rc[j] = -chargeCost(p, e / eta, f) - e * wear;
        buf.rd[j] = p * e * eta - e * wear;
      }
      if (hc) chargeHolding(X, hc, g.lo, g.hi);
      backup(X, Y, buf.rc, buf.rd, lv.lo, lv.hi, lv.J, b.frag, buf.pol, keep ? (t - from) * W : -1);
      const tmp = X; X = Y; Y = tmp;
    }
    return X;
  }

  // The best plan over blocks: for each block start and (charge level, mode), the value of the best
  // level to hold and what follows. Keeps only those values and choices; a block's trades are
  // recomputed for the chosen level as the plan is followed (rolloutServices), which keeps a year of
  // hindsight to a few megabytes. Same end rules as solve().
  function solveServices(prices, b, g, levels, plan, terminalPrice, softEnd, free) {
    const T = prices.length, W = g.S * 3, nb = plan.starts.length, L = plan.L;
    const eta = Math.sqrt(b.eff / 100), wear = b.wear / (2 * b.cap), hc = holdCosts(b, g);
    const big = (nb + 1) * W > 1 << 18;                       // a year of hindsight: its own arrays
    if (!big && sbuf.values.length < (nb + 1) * W) { sbuf.values = new Float64Array((nb + 1) * W); sbuf.choice = new Int8Array(nb * W); }
    const values = big ? new Float64Array((nb + 1) * W) : sbuf.values, choice = big ? new Int8Array(nb * W) : sbuf.choice;
    const end = values.subarray(nb * W, (nb + 1) * W);
    end.fill(NEG);
    for (let s = softEnd ? g.lo : Math.max(g.lo, g.s0); s <= g.hi; s++) {
      end[s * 3] = end[s * 3 + 1] = end[s * 3 + 2] = (s - g.s0) * g.delta * terminalPrice;
    }
    for (let i = nb - 1; i >= 0; i--) {
      const from = plan.starts[i], to = i + 1 < nb ? plan.starts[i + 1] : T;
      const Vend = values.subarray((i + 1) * W, (i + 2) * W), V = values.subarray(i * W, (i + 1) * W);
      V.fill(NEG);
      choice.fill(-1, i * W, (i + 1) * W);
      for (const k of plan.allowed[i]) {
        const X = blockBackup(prices, free, from, to, levels[k], Vend, b, g, eta, wear, false, hc);
        const r = plan.rev[i * L + k];
        for (let x = 0; x < W; x++) {
          if (X[x] <= NEG / 2) continue;
          if (X[x] + r > V[x]) { V[x] = X[x] + r; choice[i * W + x] = k; }
        }
      }
    }
    return { values, choice, starts: plan.starts, nb, T, W, eta, wear, hc };
  }

  // Follows a plan from (s, m) for `steps` steps: writes the moves and charge levels (from index 0)
  // and the level held in each block reached (lv). Returns the state at the end.
  function rolloutServices(sol, prices, b, g, levels, free, s, m, steps, moves, soc, lv) {
    const { starts, nb, T, W } = sol;
    for (let i = 0; i < nb && starts[i] < steps; i++) {
      const from = starts[i], to = i + 1 < nb ? starts[i + 1] : T;
      const k = sol.choice[i * W + s * 3 + m];
      if (k < 0) throw new Error("grid services: no feasible plan");
      lv[i] = k;
      blockBackup(prices, free, from, to, levels[k], sol.values.subarray((i + 1) * W, (i + 2) * W), b, g, sol.eta, sol.wear, true, sol.hc);
      for (let t = from; t < Math.min(to, steps); t++) {
        const j = sbuf.pol[(t - from) * W + s * 3 + m];
        s += j;
        m = j > 0 ? CHARGE : j < 0 ? DISCHARGE : IDLE;
        moves[t] = j * g.delta;
        soc[t] = s * g.delta;
      }
    }
    return { s, m };
  }

  // Perfect hindsight with grid services: every block free, actual energy and service prices.
  function servicesHindsight(prices, b, g, sv, meanP, free) {
    const T = prices.length, H = T / STEPS_PER_HOUR, levels = serviceLevels(g, sv);
    const plan = servicePlan(sv, levels, 0, H, null, (h) => sv.prices[sv.offset + h]);
    const sol = solveServices(prices, b, g, levels, plan, meanP, false, free);
    const moves = new Float64Array(T), soc = new Float64Array(T), lv = new Int8Array(plan.starts.length);
    rolloutServices(sol, prices, b, g, levels, free, g.s0, IDLE, T, moves, soc, lv);
    return { moves, soc, reserve: reserveByHour(plan, lv, levels, H, 0), levels };
  }

  function reserveByHour(plan, lv, levels, H, h0) {
    const out = new Float64Array(H);
    for (let i = 0; i < plan.starts.length; i++) {
      const a = h0 + plan.starts[i] / STEPS_PER_HOUR, z = i + 1 < plan.starts.length ? h0 + plan.starts[i + 1] / STEPS_PER_HOUR : H;
      for (let h = a; h < z; h++) out[h] = levels[lv[i]].mw;
    }
    return out;
  }

  // The agent with grid services: re-plans every hour on the latest forecasts of energy and service
  // prices, and executes the next hour. A block's level, once committed, is kept: day-ahead markets
  // commit all of the next day's blocks `gate` hours before it starts, real-time markets each block
  // as it starts. planFor(from, length): the energy-price forecast. o.lookahead: hours each plan
  // covers, extended at a gate to the end of the next day (null: to the end of the prices, where the
  // plan must end at least as full as it started). o.terminal: the price leftover energy is valued
  // at (default: the forecast's average). With o.keepPlans, every hourly plan is kept.
  function servicesAgent(prices, b, g, sv, planFor, o) {
    const { lookahead = null, keepPlans = false, free = null, terminal = null, onProgress = null } = o || {};
    const T = prices.length, H = T / STEPS_PER_HOUR, levels = serviceLevels(g, sv);
    const committed = new Int8Array(H).fill(-1);
    const moves = new Float64Array(T), soc = new Float64Array(T), reserve = new Float64Array(H);
    const plans = keepPlans ? [] : null;
    let pm = null, ps = null;
    let s = g.s0, m = IDLE;
    for (let h = 0; h < H; h++) {
      const now = sv.offset + h, hod = now % 24, dayEnd = h - hod + 24;
      let commitTo = h;                                      // hours up to here get committed now
      if (committed[h] < 0) commitTo = sv.gate > 0 ? dayEnd : h + sv.block - (now % sv.block);
      if (sv.gate > 0 && hod === 24 - sv.gate) commitTo = dayEnd + 24;
      commitTo = Math.min(H, commitTo);
      const h1 = lookahead == null ? H : Math.min(H, Math.max(h + lookahead, commitTo));
      const from = h * STEPS_PER_HOUR, len = (h1 - h) * STEPS_PER_HOUR;
      const f = planFor(from, len);
      const plan = servicePlan(sv, levels, h, h1, committed, (hh) => svcForecast(sv, now, sv.offset + hh));
      const fr = free ? free.subarray(from, from + len) : null;
      const meanF = terminal == null ? mean(f) : terminal;
      let sol = solveServices(f, b, g, levels, plan, meanF, h1 < H, fr);
      if (sol.choice[s * 3 + m] < 0) sol = solveServices(f, b, g, levels, plan, meanF, true, fr);
      const steps = keepPlans ? len : Math.max(STEPS_PER_HOUR, (commitTo - h) * STEPS_PER_HOUR);
      if (keepPlans || !pm || pm.length < steps) { pm = new Float64Array(steps); ps = new Float64Array(steps); }
      const lv = new Int8Array(plan.starts.length);
      rolloutServices(sol, f, b, g, levels, fr, s, m, steps, pm, ps, lv);
      const planned = reserveByHour(plan, lv, levels, h1 - h, 0);
      for (let i = 0; i < plan.starts.length; i++) {
        const a = h + plan.starts[i] / STEPS_PER_HOUR, z = i + 1 < plan.starts.length ? h + plan.starts[i + 1] / STEPS_PER_HOUR : h1;
        for (let hh = a; hh < Math.min(z, commitTo); hh++) if (committed[hh] < 0) committed[hh] = lv[i];
      }
      for (let k = 0; k < STEPS_PER_HOUR; k++) { moves[from + k] = pm[k]; soc[from + k] = ps[k]; }
      const last = pm[STEPS_PER_HOUR - 1];
      s = Math.round(ps[STEPS_PER_HOUR - 1] / g.delta);
      m = last > 1e-9 ? CHARGE : last < -1e-9 ? DISCHARGE : IDLE;
      reserve[h] = levels[committed[h]].mw;
      if (plans) plans.push({ tau: from, forecast: f, moves: pm, reserve: planned });
      if (onProgress && h % 24 === 0) onProgress(h / H);
    }
    return { moves, soc, reserve, levels, plans, forecast: plans ? plans[0].forecast : null };
  }

  // ---------------------------------------------------------------------------- benchmark bot
  // Buys when the price dips below its 3-hour average, sells when above. No wear model, no foresight.
  function runBot(prices, g, lookback = 12) {
    const T = prices.length;
    const moves = new Float64Array(T), soc = new Float64Array(T);
    const band = 0.05 * Math.max(10, std(prices));            // ~$2/MWh on a typical day
    let s = g.s0, sum = 0;
    for (let t = 0; t < T; t++) {
      const n = Math.min(t, lookback);
      const ref = n ? sum / n : prices[t];
      let j = 0;
      if (prices[t] < ref - band && s < g.hi) j = Math.min(g.J, g.hi - s);
      else if (prices[t] > ref + band && s > g.lo) j = -Math.min(g.J, s - g.lo);
      s += j;
      moves[t] = j * g.delta;
      soc[t] = s * g.delta;
      sum += prices[t];
      if (t >= lookback) sum -= prices[t - lookback];
    }
    return { moves, soc };
  }

  // ---------------------------------------------------------------------------- shared ledger
  // Cash, wear, cycles and trade runs, scored identically for every strategy. With grid services
  // (sv and run.reserve, MW held each hour), also what holding that power earned at the actual
  // service prices; `net` stays the trading result and `total` adds the services.
  // Wear = cycling (per MWh moved) + with NREL's model, the extra calendar ageing from holding charge
  // (holdWear); `ageing` then summarises each day for the battery-life model (ageingDays).
  function settle(prices, run, b, g, meanP, free, sv) {
    const T = prices.length;
    const eta = Math.sqrt(b.eff / 100);
    const wearPerMWh = b.wear / (2 * b.cap);
    const hc = holdCosts(b, g);
    const modes = new Int8Array(T), cum = new Float64Array(T), cumCycles = new Float64Array(T), stepNet = new Float64Array(T);
    const freeUsed = free ? new Float64Array(T) : null;
    let cash = 0, wear = 0, holdWear = 0, throughput = 0, running = 0, runs = 0, solarMWh = 0, solarValue = 0;
    for (let t = 0; t < T; t++) {
      const e = run.moves[t], p = prices[t];
      let c;
      if (e > 0) {
        const need = e / eta, f = free ? free[t] : 0;
        c = -chargeCost(p, need, f);
        if (free && p >= 0 && f > 0) {
          freeUsed[t] = Math.min(need, f);
          solarMWh += freeUsed[t];
          solarValue += p * freeUsed[t];                         // grid purchase avoided
        }
      } else {
        c = -p * e * eta;
      }
      let w = Math.abs(e) * wearPerMWh;
      if (hc) { const h = hc[Math.min(g.S - 1, Math.max(0, Math.round(run.soc[t] / g.delta)))]; w += h; holdWear += h; }
      cash += c; wear += w; throughput += Math.abs(e);
      stepNet[t] = c - w;
      running += c - w;
      cum[t] = running;
      cumCycles[t] = throughput / (2 * b.cap);
      modes[t] = e > 1e-9 ? CHARGE : e < -1e-9 ? DISCHARGE : IDLE;
      if (modes[t] !== IDLE && modes[t] !== (t ? modes[t - 1] : IDLE)) runs++;
    }
    // Energy left in (or missing from) the battery at the end is valued at the average price.
    const inventory = (run.soc[T - 1] - g.s0 * g.delta) * meanP;
    cum[T - 1] += inventory;
    stepNet[T - 1] += inventory;
    const revenue = cash + inventory;
    let services = 0, svcHourly = null;
    if (sv && run.reserve) {
      svcHourly = new Float64Array(run.reserve.length);
      for (let h = 0; h < run.reserve.length; h++) {
        svcHourly[h] = run.reserve[h] * sv.prices[sv.offset + h] * sv.availability;
        services += svcHourly[h];
      }
    }
    return {
      moves: run.moves, soc: run.soc, modes, cum, cumCycles, stepNet, revenue, wear, holdWear, net: revenue - wear, runs,
      cycles: throughput / (2 * b.cap), freeUsed, solarMWh, solarValue,
      reserve: run.reserve || null, services, svcHourly, total: revenue - wear + services,
      socPct: Array.from(run.soc, (v) => (v / b.cap) * 100),
      ageing: b.wm === "nrel" ? ageingDays(run.soc, g.s0 * g.delta, b.cap, b.temp) : null,
    };
  }

  // ---------------------------------------------------------------------------- co-located solar
  // Simulated solar output for a site (typical shape and yearly yield for the region, not measured
  // data). The panels (DC) are 1.3× the inverter (AC) rating, as is common, so on sunny middays
  // some output is "clipped": the inverter can't export it. A DC-coupled battery can store that
  // energy for free. Returns MWh of clipped energy per 15-minute step.
  // `clear`: share of clear days on average (sunnier in summer). Yearly yields come out close to
  // typical values for each region: ~24% capacity factor in Southern California, ~11% in Germany,
  // ~20% around Adelaide, and a little less than Southern California in central Texas.
  const SOLAR_SITES = {
    caiso: { lat: 34, noon: 12.0, clear: 0.78 },     // Southern California (PST)
    ercot: { lat: 31, noon: 12.5, clear: 0.72 },     // central Texas (CST)
    de:    { lat: 51, noon: 12.3, clear: 0.30 },     // central Germany (CET)
    sa:    { lat: -35, noon: 12.7, clear: 0.66 },    // Adelaide (AEST market time)
    sim:   { lat: 34, noon: 12.0, clear: 0.78 },
  };
  const DC_AC_RATIO = 1.3;

  function solarProfile(startMs, T, siteKey, mwDC, seed) {
    const site = SOLAR_SITES[siteKey] || SOLAR_SITES.sim;
    const dc = new Float64Array(T);
    if (!(mwDC > 0)) return dc;
    const rng = mulberry32(seed >>> 0);
    const north = site.lat >= 0 ? 1 : -1;
    const swing = Math.max(1, (Math.abs(site.lat) - 10) / 40 * 4.5);    // day-length swing, hours
    let lastDay = -1, cloud = 1, season = 0;
    for (let t = 0; t < T; t++) {
      const ms = startMs + t * STEP_MS;
      const day = Math.floor(ms / DAY_MS);
      if (day !== lastDay) {
        lastDay = day;
        const d = new Date(ms);
        const doy = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY_MS;
        season = north * Math.cos((2 * Math.PI * (doy - 172)) / 365);   // +1 midsummer, −1 midwinter
        const clearChance = Math.min(0.95, site.clear * (1 + 0.35 * season));
        cloud = rng() < clearChance ? 0.88 + 0.12 * rng() : 0.1 + 0.45 * rng();
      }
      const hours = (ms % DAY_MS) / 3600e3 + DT / 2;
      const length = 12 + swing * season;
      const x = (hours - (site.noon - length / 2)) / length;
      // Clear-sky noon output: ~95% of panel rating in summer, lower in winter at high latitudes.
      const peak = 0.95 - (1 - season) / 2 * Math.max(0.15, (Math.abs(site.lat) - 20) / 40 * 0.55);
      if (x > 0 && x < 1) dc[t] = Math.pow(Math.sin(Math.PI * x), 1.3) * peak * cloud * mwDC;
    }
    return dc;
  }

  // Clipped (free) MWh per step, plus totals for reporting.
  function solarClipping(startMs, T, siteKey, mwDC, seed) {
    const dc = solarProfile(startMs, T, siteKey, mwDC, seed);
    const limit = mwDC / DC_AC_RATIO, free = new Float64Array(T);
    let produced = 0, clipped = 0;
    for (let t = 0; t < T; t++) {
      produced += dc[t] * DT;
      free[t] = Math.max(0, dc[t] - limit) * DT;
      clipped += free[t];
    }
    return { free, producedMWh: produced, clippedMWh: clipped, inverterMW: limit };
  }

  // ---------------------------------------------------------------------------- one 48h window
  // opts: { mode: "forecast" | "hindsight", fe: forecast error %, seed, free (clipped solar per step),
  //         forecast(from, length): a trained model's forecast for this window (else the simulated one),
  //         services: grid services chosen hourly (see svcSettings; offset: the window's first hour
  //         in services.prices), bot: the rule-based bot's battery, if different }
  function runWindow(prices, b, opts) {
    const g = socGrid(b);
    const meanP = mean(prices);
    const free = opts.free || null;
    const sv = svcSettings(opts.services, opts.services && opts.services.offset);
    const hind = settle(prices, sv ? servicesHindsight(prices, b, g, sv, meanP, free) : hindsightAgent(prices, b, g, meanP, free),
                        b, g, meanP, free, sv);
    const model = typeof opts.forecast === "function" ? opts.forecast : null;
    const useForecast = opts.mode === "forecast" && !!(model || opts.fe > 0);
    let ai = hind, forecast = null, plans = null;
    if (useForecast) {
      let run;
      if (sv) {
        const scale = std(prices) + 0.5 * Math.abs(meanP), smooth = smooth3h(prices);
        run = servicesAgent(prices, b, g, sv, model || ((from) => forecastAt(prices, smooth, from, opts.fe, scale, meanP, opts.seed)),
                            { keepPlans: true, free, terminal: meanP });
      } else {
        run = forecastAgent(prices, b, g, opts.fe, opts.seed, meanP, free, model);
      }
      ai = settle(prices, run, b, g, meanP, free, sv);
      forecast = run.forecast;
      plans = run.plans;
    } else {
      plans = [{ tau: 0, forecast: prices, moves: hind.moves, reserve: hind.reserve }];
    }
    const bb = opts.bot || b, gb = opts.bot ? socGrid(bb) : g;
    const bot = settle(prices, runBot(prices, gb), bb, gb, meanP, free);
    return { g, meanP, ai, hind, bot, forecast, plans, useForecast, services: sv };
  }

  // ---------------------------------------------------------------------------- "why this trade?"
  // Reconstructs the reasoning behind the AI's trade at step t of a 48-hour window, from the plan
  // it was following at that moment (forecast mode: the hourly re-plan; hindsight: actual prices).
  function explainTrade(prices, w, b, t) {
    const ai = w.ai, e = ai.moves[t];
    if (!(Math.abs(e) > 1e-9)) return null;
    const eta = Math.sqrt(b.eff / 100), wearRound = b.wear / b.cap;     // wear per MWh in and out
    const plan = w.plans.length > 1 ? w.plans[Math.floor(t / STEPS_PER_HOUR)] : w.plans[0];
    const k = t - plan.tau, pm = plan.moves, fc = plan.forecast;
    const runAvg = (moves, px, from, dir, step) => {        // energy-weighted price of the next run in a direction
      let i = from;
      while (i >= 0 && i < moves.length && !(Math.sign(moves[i]) === dir)) i += step;
      if (i < 0 || i >= moves.length) return null;
      let sum = 0, mwh = 0, first = i, last = i;
      while (i >= 0 && i < moves.length && Math.sign(moves[i]) === dir) { sum += px[i] * Math.abs(moves[i]); mwh += Math.abs(moves[i]); last = i; i += step; }
      return { price: sum / mwh, from: Math.min(first, last), to: Math.max(first, last), mwh };
    };
    const out = { kind: e > 0 ? "buy" : "sell", t, price: prices[t], mw: Math.abs(e) / DT, mwh: Math.abs(e),
                  planTau: plan.tau, eta, wearRound, botMove: w.bot.moves[t] };
    if (e > 0) {
      const sell = runAvg(pm, fc, k + 1, -1, 1);                  // where the plan intended to sell
      out.expected = sell ? { price: sell.price, from: plan.tau + sell.from, to: plan.tau + sell.to } : null;
      out.costPerStored = prices[t] / eta;
      if (ai.freeUsed && ai.freeUsed[t] > 0) {
        out.freeMWh = ai.freeUsed[t];
        out.costPerStored = Math.max(0, (e / eta - ai.freeUsed[t]) * prices[t]) / e;
      }
      out.margin = sell ? sell.price * eta - out.costPerStored - wearRound : null;
      const actual = runAvg(ai.moves, prices, t + 1, -1, 1);      // what really happened next
      out.actual = actual ? { price: actual.price, from: actual.from, to: actual.to } : null;
      out.cheapestAhead = Math.min(...Array.from(fc).slice(k, Math.min(fc.length, k + 96)));
    } else {
      const bought = runAvg(ai.moves, prices, t - 1, 1, -1);      // the energy being sold was bought here
      const paid = bought ? bought.price : w.meanP;
      let paidPerStored = paid / eta;
      if (bought && ai.freeUsed) {
        let freeE = 0, gridCost = 0, stored = 0;
        for (let i = bought.from; i <= bought.to; i++) {
          freeE += ai.freeUsed[i];
          gridCost += Math.max(0, ai.moves[i] / eta - ai.freeUsed[i]) * prices[i];
          stored += ai.moves[i];
        }
        if (freeE > 0) paidPerStored = gridCost / stored;
      }
      out.bought = bought ? { price: paid, from: bought.from, to: bought.to } : null;
      if (!bought) {
        // Selling energy the battery held from the start: the plan refills it later, more cheaply.
        const rebuy = runAvg(pm, fc, k + 1, 1, 1);
        if (rebuy) {
          out.rebuy = { price: rebuy.price, from: plan.tau + rebuy.from, to: plan.tau + rebuy.to };
          paidPerStored = rebuy.price / eta;
        }
      }
      out.costPerStored = paidPerStored;
      out.margin = prices[t] * eta - paidPerStored - wearRound;
      let best = -Infinity, bestAt = -1;                          // the best price the plan still expected
      for (let i = k + 1; i < Math.min(fc.length, k + 48); i++) if (fc[i] > best) { best = fc[i]; bestAt = i; }
      out.aheadMax = bestAt >= 0 ? { price: best, at: plan.tau + bestAt } : null;
    }
    return out;
  }

  // ---------------------------------------------------------------------------- battery lifetime
  // Year-by-year cash flows over the project life with physical battery wear:
  //  - health (usable capacity) falls with age and use: with o.fade (NREL's model, ageCurve: the
  //    capacity of new cells at the end of each year), each batch of cells ages from new along that
  //    curve; otherwise by 20% over `cycleLife` full cycles plus `calendarFade` a year
  //  - when health drops below `augmentAt`, new cells restore it to 100% (cost per kWh replaced,
  //    getting cheaper each year)
  //  - trading revenue scales with health; other revenue (grid services, capacity) does not
  //  - O&M is a fixed share of the installed cost per year (omBase: cost before any tax credit)
  // o: { years, capex, omBase, capKWh, trading, cyclesPerYear, other, cycleLife, calendarFade, fade, augmentAt,
  //      augCost, augDecline, omPct, discount, warrantyCycles }
  function lifetime(o) {
    const fadePerCycle = 0.2 / o.cycleLife;
    const rows = [], flows = [-o.capex];
    const batches = o.fade ? [{ from: 0, size: 1 }] : null;     // cells bought at the start of year `from`
    const fadeAt = (age) => o.fade[Math.min(o.fade.length - 1, age)];
    let health = 1, cum = -o.capex, npv = -o.capex, payback = null, augments = 0, firstAug = null, augTotal = 0;
    for (let y = 0; y < o.years; y++) {
      const start = health;
      const end = batches ? batches.reduce((h, c) => h + c.size * fadeAt(y + 1 - c.from), 0)
        : start - o.calendarFade - o.cyclesPerYear * fadePerCycle;
      const revenue = o.trading * (start + end) / 2 + o.other;
      const om = o.omPct * (o.omBase != null ? o.omBase : o.capex);   // O&M on the full installed cost
      let aug = 0, after = end;
      if (end < o.augmentAt && y < o.years - 1) {
        aug = (1 - end) * o.capKWh * o.augCost * Math.pow(1 - o.augDecline, y);
        if (batches) batches.push({ from: y + 1, size: 1 - end });
        after = 1;
        augments++;
        if (firstAug == null) firstAug = y + 1;
        augTotal += aug;
      }
      const cf = revenue - om - aug;
      if (payback == null && cum + cf >= 0) payback = y + (cf > 0 ? -cum / cf : 1);
      cum += cf;
      npv += cf / Math.pow(1 + o.discount, y + 1);
      flows.push(cf);
      rows.push({ year: y + 1, healthStart: start, healthEnd: end, healthAfter: after, revenue, om, aug, cf, cum });
      health = after;
    }
    const npvAt = (r) => flows.reduce((s, f, i) => s + f / Math.pow(1 + r, i), 0);
    let irr = null;
    if (npvAt(-0.99) * npvAt(1) < 0) {
      let lo = -0.99, hi = 1;
      for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (npvAt(lo) * npvAt(mid) <= 0) hi = mid; else lo = mid; }
      irr = (lo + hi) / 2;
    }
    return { rows, npv, irr, payback, augments, firstAug, augTotal,
             withinWarranty: o.cyclesPerYear <= o.warrantyCycles, finalCum: cum };
  }

  // ---------------------------------------------------------------------------- a full year
  // Operates the battery over every whole day of `prices` (15-minute steps from startMs).
  //  - AI (forecast mode): re-plans every hour on a fresh forecast for the next `lookaheadHours`
  //    and executes the next hour, exactly like the 48-hour view but for a whole year.
  //  - Perfect hindsight: ONE optimisation over the entire year on the actual prices, i.e. the
  //    most any strategy could have earned.
  //  - Rule-based bot over the same prices.
  // opts.solar: { site, mwDC, seed } adds co-located solar whose clipped output charges the battery for free.
  // opts.model: a trained model's hourly forecasts for this year (see modelForecast), or
  // opts.forecast(from, length): the AI plans on those instead of the simulated forecasts.
  // opts.services: grid services chosen hourly (see svcSettings): every strategy except the bot
  // decides each block how much power to hold back for them. opts.bot: the bot's battery, if different.
  // Results are reported per calendar month; `scale` converts to 365 days if the data is shorter.
  function annual(prices, startMs, b, opts, onProgress) {
    const days = Math.floor(prices.length / STEPS_PER_DAY);
    const T = days * STEPS_PER_DAY;
    const all = prices.length === T ? prices : prices.subarray(0, T);
    const g = socGrid(b);
    const meanAll = mean(all);
    const model = typeof opts.forecast === "function" ? opts.forecast : opts.model ? modelForecast(all, opts.model) : null;
    // A boolean, not the forecast function: the demo runs this in a worker and posts the result back.
    const useForecast = opts.mode === "forecast" && !!(model || opts.fe > 0);
    const replanSteps = Math.max(1, Math.round((opts.replanHours || 1) * STEPS_PER_HOUR));
    const lookahead = Math.max(replanSteps, Math.round((opts.lookaheadHours || 24) * STEPS_PER_HOUR));
    const solar = opts.solar && opts.solar.mwDC > 0 ? solarClipping(startMs, T, opts.solar.site, opts.solar.mwDC, opts.solar.seed || 1) : null;
    const free = solar ? solar.free : null;
    const sv = svcSettings(opts.services, 0);

    // Rolling-horizon operation on forecasts. Intermediate plans value leftover energy at the
    // forecast's average price; the last plan must end at least as full as the year started.
    function rolling() {
      const moves = new Float64Array(T), soc = new Float64Array(T);
      const smooth = smooth3h(all);
      let s = g.s0, m = IDLE, n = 0;
      for (let from = 0; from < T; from += replanSteps, n++) {
        const end = Math.min(T, from + lookahead);
        const win = all.subarray(from, end);
        const meanW = mean(win);
        const scale = std(win) + 0.5 * Math.abs(meanW);
        const plan = model ? model(from, end - from)
          : forecastAt(win, smooth.subarray(from, end), 0, opts.fe, scale, meanW, (opts.seed || 0) + n * 7919);
        const pol = solve(plan, b, g, mean(plan), replanSteps, end < T, free ? free.subarray(from, end) : null);
        ({ s, m } = rollout(pol, g, Math.min(replanSteps, win.length), s, m, moves, soc, from));
        if (onProgress && n % 96 === 0) onProgress(0.15 + 0.85 * from / T);
      }
      return { moves, soc };
    }

    // The same with grid services: re-plans every hour (servicesAgent).
    function rollingServices() {
      const smooth = model ? null : smooth3h(all);
      const planFor = (from, len) => {
        if (model) return model(from, len);
        const win = all.subarray(from, from + len), meanW = mean(win);
        return forecastAt(win, smooth.subarray(from, from + len), 0, opts.fe, std(win) + 0.5 * Math.abs(meanW), meanW,
                          (opts.seed || 0) + (from / STEPS_PER_HOUR) * 7919);
      };
      return servicesAgent(all, b, g, sv, planFor, { lookahead: Math.round(lookahead / STEPS_PER_HOUR), free,
                           onProgress: onProgress && ((x) => onProgress(0.15 + 0.85 * x)) });
    }

    const summarise = (run, bb = b, gb = g) => {
      const r = settle(all, run, bb, gb, meanAll, free, sv);
      const monthly = [];
      let key = null;
      for (let t = 0; t < T; t++) {
        const dt = new Date(startMs + t * STEP_MS);
        const k = dt.getUTCFullYear() * 12 + dt.getUTCMonth();
        if (k !== key) { monthly.push({ year: dt.getUTCFullYear(), month: dt.getUTCMonth(), net: 0, cycles: 0, services: 0 }); key = k; }
        const cur = monthly[monthly.length - 1];
        cur.net += r.stepNet[t];
        cur.cycles += Math.abs(run.moves[t]) / (2 * bb.cap);
        if (r.svcHourly && t % STEPS_PER_HOUR === 0) cur.services += r.svcHourly[t / STEPS_PER_HOUR];
      }
      let minSoc = Infinity, maxSoc = -Infinity;
      for (let t = 0; t < T; t++) { if (run.soc[t] < minSoc) minSoc = run.soc[t]; if (run.soc[t] > maxSoc) maxSoc = run.soc[t]; }
      return { net: r.net, revenue: r.revenue, wear: r.wear, holdWear: r.holdWear, cycles: r.cycles, runs: r.runs, monthly,
               solarMWh: r.solarMWh, solarValue: r.solarValue, minSoc, maxSoc, ageing: r.ageing,
               services: r.services, total: r.total, reservedMW: r.reserve ? mean(r.reserve) : 0, reserve: r.reserve,
               soc: opts.keepSoc ? run.soc : undefined };
    };

    const hind = summarise(sv ? servicesHindsight(all, b, g, sv, meanAll, free) : hindsightAgent(all, b, g, meanAll, free));
    if (onProgress) onProgress(0.15);
    const ai = useForecast ? summarise(sv ? rollingServices() : rolling()) : hind;
    const bb = opts.bot || b, gb = opts.bot ? socGrid(bb) : g;
    const bot = summarise(runBot(all, gb), bb, gb);
    if (onProgress) onProgress(1);
    return { days, scale: 365 / days, useForecast, ai, hind, bot,
             solar: solar ? { producedMWh: solar.producedMWh, clippedMWh: solar.clippedMWh, inverterMW: solar.inverterMW } : null };
  }

  // ---------------------------------------------------------------------------- CSV upload
  function parseDate(s) {
    if (!s) return null;
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2}))?/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
    m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T,]+(\d{1,2}):(\d{2}))?/);
    if (m) {
      const dayFirst = s.includes(".") || +m[1] > 12;
      const D = dayFirst ? +m[1] : +m[2], M = dayFirst ? +m[2] : +m[1];
      return Date.UTC(+m[3], M - 1, D, +(m[4] || 0), +(m[5] || 0));
    }
    return null;
  }

  // Finds a price column (and timestamps if present) and resamples to 15 minutes.
  // Keeps up to about one year (366 days) so the full-year view can use it.
  function parseUpload(text, filename) {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 3) throw new Error("That file looks empty.");
    const delim = [",", ";", "\t"].reduce((a, d) => (lines[0].split(d).length > lines[0].split(a).length ? d : a), ",");
    const split = (l) => l.split(delim).map((c) => c.trim().replace(/^"(.*)"$/, "$1").trim());
    const toNum = (s) => {
      if (!s) return NaN;
      let t = s.replace(/\s/g, "");
      if (delim === ";" && t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");   // European decimals
      return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t) ? parseFloat(t) : NaN;
    };
    const rows = lines.map(split);
    const header = rows[0].some((c) => c && Number.isNaN(toNum(c)) && parseDate(c) === null) ? rows.shift() : null;
    const ncol = Math.max(...rows.slice(0, 50).map((r) => r.length));
    const sample = rows.slice(0, 300);
    const share = (test) => (c) => sample.filter((r) => test(r[c])).length / sample.length;
    let dateCol = -1;
    for (let c = 0; c < ncol; c++) if (share((v) => parseDate(v) !== null)(c) > 0.9) { dateCol = c; break; }
    const priceCols = [];
    for (let c = 0; c < ncol; c++) if (c !== dateCol && share((v) => !Number.isNaN(toNum(v)))(c) > 0.9) priceCols.push(c);
    if (!priceCols.length) throw new Error("Couldn't find a column of prices in that file.");
    let pc = priceCols[priceCols.length - 1];
    if (header) {
      const named = priceCols.find((c) => /price|lmp|rrp|spot|eur|usd|aud|gbp|mwh/i.test(header[c] || ""));
      if (named !== undefined) pc = named;
    }
    const vals = [], times = [];
    for (const r of rows) {
      const v = toNum(r[pc]);
      if (Number.isNaN(v)) continue;
      vals.push(v);
      if (dateCol >= 0) times.push(parseDate(r[dateCol]));
    }
    let step = 60, startMs = todayMs();
    const timed = dateCol >= 0 && times.length > 2 && times.every((t) => t !== null);
    if (timed) {
      if (times[times.length - 1] < times[0]) { vals.reverse(); times.reverse(); }
      const diffs = times.slice(1).map((t, i) => (t - times[i]) / 60000).filter((d) => d > 0).sort((a, b) => a - b);
      step = Math.round(diffs[Math.floor(diffs.length / 2)]);
      startMs = times[0];
    }
    let p15;
    if (step >= 15 && step % 15 === 0) {
      p15 = vals.flatMap((v) => Array(step / 15).fill(v));
    } else if (step > 0 && step < 15 && 15 % step === 0) {
      const k = 15 / step;
      p15 = [];
      for (let i = 0; i + k <= vals.length; i += k) p15.push(mean(vals.slice(i, i + k)));
    } else {
      throw new Error(`Unsupported time step (${step} min). Use 5, 15, 30 or 60-minute prices.`);
    }
    if (p15.length < N) throw new Error(`Need at least 48 hours of prices; this file has about ${Math.floor(p15.length / 4)} hours.`);
    p15 = p15.slice(0, STEPS_PER_DAY * 366);
    const h = (header || []).join(" ");
    const currency = /€|eur/i.test(h) ? "€" : /£|gbp/i.test(h) ? "£" : /aud|a\$/i.test(h) ? "A$" : "$";
    const days = Math.floor(p15.length / STEPS_PER_DAY);
    return {
      label: "Your data", name: filename, currency, unit: `${currency}/MWh`,
      tz: timed ? "times as in your file" : "no timestamps found; assumed hourly",
      source: "your uploaded file (processed only in this browser)",
      start: fmtNaive(startMs), prices: p15, typical: 0,
      note: `Loaded ${days} day${days === 1 ? "" : "s"} of ${timed ? step + "-minute" : "hourly"} prices`,
    };
  }

  return {
    STEPS_PER_HOUR, STEPS_PER_DAY, DT, N, IDLE, CHARGE, DISCHARGE, DAY_MS, STEP_MS,
    mean, std, parseNaive, fmtNaive, todayMs, mulberry32, gaussian,
    generateMarket, socGrid, solve, rollout, hindsightAgent, smooth3h, forecastAt, decodeForecast, modelForecast, forecastAgent,
    runBot, settle, runWindow, annual, parseDate, parseUpload,
    SERVICE_RULES, decodeSeries, svcSettings, serviceLevels, svcForecast, servicePlan, solveServices, rolloutServices, servicesHindsight, servicesAgent,
    SOLAR_SITES, DC_AC_RATIO, solarProfile, solarClipping, explainTrade, lifetime,
    LFP, PACK_FADE, anodePotential, kCal, kCyc, powerStep, ageingDays, ageCurve, cycleLife, holdCosts,
  };
}

if (typeof window !== "undefined") window.GridEngine = createEngine();
if (typeof module !== "undefined" && module.exports) module.exports = createEngine;
