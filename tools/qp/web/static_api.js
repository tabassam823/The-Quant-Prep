"use strict";
// Browser-side implementation of the Quant Prep /api/* contract for static GitHub Pages hosting.
// Mirrors tools/qp/state.py, tools/qp/planner.py, tools/qp/drills.py, and tools/qp/server.py.

(function (global) {
  const STORAGE_KEY = "qp_state_v2";
  const SCHEMA_VERSION = 2;
  const V1_DEFAULT_TRACKS = new Set(["quant-trader", "quant-research", "quant-dev"]);
  const MASTERY_LABELS = ["unseen", "studied", "practiced", "mastered", "interview-ready"];
  const GRADES = ["again", "hard", "good", "easy"];
  const MIN_EASE = 1.3;
  const TIER_WEIGHT = { core: 1.0, advanced: 0.6, senior: 0.4 };
  const MATURE_DAYS = 21;
  const SOLID = 3;
  const MAX_GAMES = 64;

  let vaultPromise = null;
  const noteCache = new Map();
  const games = new Map();

  function defaultProfile() {
    const d = global.QP_STATIC_DEFAULTS || {};
    return {
      tracks: Array.isArray(d.tracks) && d.tracks.length ? [...d.tracks] : ["quant-trader"],
      hours_per_week: typeof d.hours_per_week === "number" ? d.hours_per_week : 12,
      new_cards_per_day: typeof d.new_cards_per_day === "number" ? d.new_cards_per_day : 20,
    };
  }

  function emptyState() {
    return {
      version: SCHEMA_VERSION,
      profile: defaultProfile(),
      topics: {},
      cards: {},
      drills: [],
      activity: {},
    };
  }

  function migrateV1(data) {
    const profile = { ...(data.profile || {}) };
    const tracks = profile.tracks;
    if (
      Array.isArray(tracks) &&
      tracks.length === V1_DEFAULT_TRACKS.size &&
      tracks.every((t) => V1_DEFAULT_TRACKS.has(t))
    ) {
      profile.tracks = [...tracks, "quant-risk"];
    }
    return { ...data, version: SCHEMA_VERSION, profile };
  }

  function normalizeState(raw) {
    if (!raw || typeof raw !== "object") return emptyState();
    let data = raw;
    if (data.version === 1) data = migrateV1(data);
    if (data.version !== SCHEMA_VERSION) {
      throw new Error(`Unsupported state version ${String(data.version)}; expected ${SCHEMA_VERSION}`);
    }
    const base = emptyState();
    return {
      ...base,
      ...data,
      profile: { ...defaultProfile(), ...(data.profile || {}) },
      topics: data.topics && typeof data.topics === "object" ? data.topics : {},
      cards: data.cards && typeof data.cards === "object" ? data.cards : {},
      drills: Array.isArray(data.drills) ? data.drills : [],
      activity: data.activity && typeof data.activity === "object" ? data.activity : {},
    };
  }

  function loadState() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return emptyState();
      return normalizeState(JSON.parse(raw));
    } catch {
      return emptyState();
    }
  }

  function saveState(state) {
    global.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  // ---------- dates ----------
  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function addDaysISO(iso, days) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return dt.toISOString().slice(0, 10);
  }

  function nowISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${todayISO()}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  // ---------- state helpers ----------
  function getMastery(state, topicId) {
    return Number(state.topics[topicId]?.mastery || 0);
  }

  function getCard(state, cardId) {
    const raw = state.cards[cardId];
    return {
      ease: raw?.ease ?? 2.5,
      interval: raw?.interval ?? 0,
      reps: raw?.reps ?? 0,
      lapses: raw?.lapses ?? 0,
      due: raw?.due ?? "",
      last: raw?.last ?? "",
      first: raw?.first ?? "",
    };
  }

  function bumpActivity(state, kind) {
    const t = todayISO();
    if (!state.activity[t]) state.activity[t] = {};
    state.activity[t][kind] = (state.activity[t][kind] || 0) + 1;
  }

  function computeStreak(state) {
    const days = new Set(Object.keys(state.activity || {}));
    let d = todayISO();
    if (!days.has(d)) d = addDaysISO(d, -1);
    let n = 0;
    while (days.has(d)) {
      n += 1;
      d = addDaysISO(d, -1);
    }
    return n;
  }

  function newCardsSeenToday(state) {
    const t = todayISO();
    let count = 0;
    for (const c of Object.values(state.cards)) {
      if (c && c.first === t) count += 1;
    }
    return count;
  }

  function scheduleCard(card, grade, onISO) {
    if (!GRADES.includes(grade)) throw new Error(`unknown grade ${grade}`);
    let { ease, interval, reps, lapses } = card;
    if (grade === "again") {
      lapses += reps || interval ? 1 : 0;
      reps = 0;
      interval = 0;
      ease = Math.max(MIN_EASE, ease - 0.2);
    } else if (grade === "hard") {
      interval = Math.max(1, Math.round(interval * 1.2));
      ease = Math.max(MIN_EASE, ease - 0.15);
      reps += 1;
    } else if (grade === "good") {
      interval = reps === 0 ? 1 : reps === 1 ? 3 : Math.max(interval + 1, Math.round(interval * ease));
      reps += 1;
    } else {
      interval = reps === 0 ? 4 : Math.max(interval + 1, Math.round(interval * ease * 1.3));
      ease += 0.15;
      reps += 1;
    }
    return {
      ease: Math.round(ease * 1000) / 1000,
      interval,
      reps,
      lapses,
      due: addDaysISO(onISO, interval),
      last: onISO,
    };
  }

  // ---------- vault loading ----------
  async function getVault() {
    if (!vaultPromise) {
      vaultPromise = fetch("data/vault.json").then((res) => {
        if (!res.ok) throw new Error(`Failed to load data/vault.json (HTTP ${res.status})`);
        return res.json();
      });
    }
    return vaultPromise;
  }

  async function getNoteDoc(note) {
    if (!noteCache.has(note.id)) {
      const res = await fetch(`data/notes/${note.body_file}`);
      if (!res.ok) throw new Error(`Failed to load note ${note.id} (HTTP ${res.status})`);
      noteCache.set(note.id, await res.json());
    }
    return noteCache.get(note.id);
  }

  function resolveNote(vault, query) {
    if (vault.notes[query]) return vault.notes[query];
    const q = query.trim().toLowerCase();
    if (vault.notes[q]) return vault.notes[q];
    const all = Object.values(vault.notes);
    const byPrefix = all.filter((n) => n.id.startsWith(q));
    if (byPrefix.length === 1) return byPrefix[0];
    const bySub = all.filter((n) => n.id.includes(q) || n.title.toLowerCase().includes(q));
    if (bySub.length === 1) return bySub[0];
    return null;
  }

  // ---------- planner ----------
  function vaultTopics(vault, tracks) {
    const out = [];
    const trackSet = tracks && tracks.length ? new Set(tracks) : null;
    for (const sec of vault.sections) {
      for (const nid of sec.note_ids) {
        const n = vault.notes[nid];
        if (!n || !n.trackable) continue;
        if (!trackSet || n.tracks.some((t) => trackSet.has(t))) out.push(n);
      }
    }
    return out;
  }

  function cardMaturity(state, cardIds) {
    if (!cardIds.length) return null;
    let sum = 0;
    for (const cid of cardIds) {
      sum += Math.min(getCard(state, cid).interval / MATURE_DAYS, 1.0);
    }
    return sum / cardIds.length;
  }

  function topicReadiness(state, note) {
    const base = getMastery(state, note.id) / 4;
    const mat = cardMaturity(state, note.card_ids);
    return mat === null ? base : 0.5 * base + 0.5 * mat;
  }

  function noteWeight(note) {
    return Math.max(note.est_hours || 0, 1.0) * (TIER_WEIGHT[note.tier] ?? 1.0);
  }

  function weightedReadiness(state, notes) {
    let total = 0;
    let acc = 0;
    for (const n of notes) {
      const w = noteWeight(n);
      total += w;
      acc += w * topicReadiness(state, n);
    }
    return total ? acc / total : 0.0;
  }

  function remainingHours(state, note) {
    return (note.est_hours || 0) * Math.max(0, SOLID - getMastery(state, note.id)) / SOLID;
  }

  function trackSummary(vault, state, track) {
    const topics = vaultTopics(vault, [track]);
    return {
      track,
      topics: topics.length,
      solid: topics.filter((t) => getMastery(state, t.id) >= SOLID).length,
      readiness: weightedReadiness(state, topics),
      hours_left: topics.reduce((a, t) => a + remainingHours(state, t), 0),
    };
  }

  function firmFocus(vault, firm) {
    const ids = firm.focus || [];
    const focus = ids.map((i) => vault.notes[i]).filter((n) => n && n.trackable);
    return focus.length ? focus : vaultTopics(vault, firm.tracks);
  }

  function firmReadiness(vault, state, firm) {
    return weightedReadiness(state, firmFocus(vault, firm));
  }

  function blockers(vault, state, note) {
    return (note.prereqs || []).filter((p) => vault.notes[p] && getMastery(state, p) < 2);
  }

  function cmpPriority(a, b, tiers) {
    const ta = tiers.indexOf(a.tier);
    const tb = tiers.indexOf(b.tier);
    const ia = ta === -1 ? 9 : ta;
    const ib = tb === -1 ? 9 : tb;
    if (ia !== ib) return ia - ib;
    if (a.section !== b.section) return a.section < b.section ? -1 : 1;
    return (a.order || 0) - (b.order || 0);
  }

  function nextTopics(vault, state, tracks, limit = 5) {
    const open = vaultTopics(vault, tracks).filter((n) => getMastery(state, n.id) < SOLID);
    open.sort((a, b) => {
      const ba = blockers(vault, state, a).length > 0 ? 1 : 0;
      const bb = blockers(vault, state, b).length > 0 ? 1 : 0;
      if (ba !== bb) return ba - bb;
      const ua = getMastery(state, a.id) === 0 ? 1 : 0;
      const ub = getMastery(state, b.id) === 0 ? 1 : 0;
      if (ua !== ub) return ua - ub;
      return cmpPriority(a, b, vault.tiers);
    });
    return open.slice(0, limit).map((n) => [n, blockers(vault, state, n)]);
  }

  function studyOrder(vault, state, tracks, tiers) {
    const wanted = new Map();
    const stack = vaultTopics(vault, tracks).filter((n) => tiers.includes(n.tier) && getMastery(state, n.id) < SOLID);
    while (stack.length) {
      const n = stack.pop();
      if (wanted.has(n.id)) continue;
      wanted.set(n.id, n);
      for (const p of n.prereqs || []) {
        const pn = vault.notes[p];
        if (pn && pn.trackable && getMastery(state, pn.id) < SOLID) stack.push(pn);
      }
    }
    const indeg = new Map();
    const children = new Map();
    for (const id of wanted.keys()) {
      indeg.set(id, 0);
      children.set(id, []);
    }
    for (const n of wanted.values()) {
      for (const p of n.prereqs || []) {
        if (wanted.has(p)) {
          indeg.set(n.id, indeg.get(n.id) + 1);
          children.get(p).push(n.id);
        }
      }
    }
    const ready = [];
    for (const [id, d] of indeg.entries()) {
      if (d === 0) ready.push(wanted.get(id));
    }
    ready.sort((a, b) => cmpPriority(a, b, vault.tiers));
    const order = [];
    const seen = new Set();
    while (ready.length) {
      const n = ready.shift();
      order.push(n);
      seen.add(n.id);
      for (const c of children.get(n.id)) {
        indeg.set(c, indeg.get(c) - 1);
        if (indeg.get(c) === 0) ready.push(wanted.get(c));
      }
      ready.sort((a, b) => cmpPriority(a, b, vault.tiers));
    }
    if (order.length !== wanted.size) {
      const rest = [...wanted.values()].filter((n) => !seen.has(n.id));
      rest.sort((a, b) => cmpPriority(a, b, vault.tiers));
      order.push(...rest);
    }
    return order;
  }

  function weeklyPlan(vault, state, tracks, hoursPerWeek, tiers) {
    if (!(hoursPerWeek > 0)) throw new Error("hours_per_week must be positive");
    const start = todayISO();
    const weeks = [];
    let current = null;
    for (const note of studyOrder(vault, state, tracks, tiers)) {
      const hours = Math.max(remainingHours(state, note), 0.5);
      if (!current || (current.hours + hours > hoursPerWeek && current.topics.length)) {
        current = {
          week: weeks.length + 1,
          starts: addDaysISO(start, weeks.length * 7),
          hours: 0.0,
          topics: [],
        };
        weeks.push(current);
      }
      current.topics.push(note);
      current.hours += hours;
    }
    return weeks;
  }

  function dueCards(vault, state, tracks, limit = null) {
    const t = todayISO();
    const due = [];
    const fresh = [];
    for (const note of vaultTopics(vault, tracks)) {
      for (const cid of note.card_ids) {
        const card = vault.cards[cid];
        const sched = getCard(state, cid);
        if (!sched.due) fresh.push(card);
        else if (sched.due <= t) due.push([sched.due, card]);
      }
    }
    due.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const budget = Math.max(0, Number(state.profile.new_cards_per_day ?? 20) - newCardsSeenToday(state));
    const out = due.map((x) => x[1]).concat(fresh.slice(0, budget));
    return limit ? out.slice(0, limit) : out;
  }

  function counts(vault, state, tracks) {
    const t = todayISO();
    const cards = [];
    for (const n of vaultTopics(vault, tracks)) {
      for (const cid of n.card_ids) cards.push(cid);
    }
    const seen = cards.map((cid) => getCard(state, cid)).filter((s) => Boolean(s.due));
    return {
      cards: cards.length,
      cards_seen: seen.length,
      cards_due: seen.filter((s) => s.due <= t).length,
      cards_mature: seen.filter((s) => s.interval >= MATURE_DAYS).length,
    };
  }

  function topicRow(state, n) {
    return {
      id: n.id,
      title: n.title,
      type: n.type,
      tier: n.tier,
      status: n.status,
      tracks: n.tracks,
      hours: n.est_hours,
      cards: n.card_ids.length,
      prereqs: n.prereqs,
      path: n.path,
      mastery: n.trackable ? getMastery(state, n.id) : null,
      readiness: n.trackable ? Math.round(topicReadiness(state, n) * 1000) / 1000 : null,
    };
  }

  // ---------- drills ----------
  function gcd(a, b) {
    a = Math.abs(a);
    b = Math.abs(b);
    while (b !== 0) {
      const t = a % b;
      a = b;
      b = t;
    }
    return a || 1;
  }

  function frac(num, den = 1) {
    if (den === 0) throw new Error("division by zero");
    if (den < 0) {
      num = -num;
      den = -den;
    }
    const g = gcd(num, den);
    return { num: num / g, den: den / g };
  }

  function addFrac(a, b) {
    return frac(a.num * b.den + b.num * a.den, a.den * b.den);
  }

  function mulFrac(a, b) {
    return frac(a.num * b.num, a.den * b.den);
  }

  function terminates(f) {
    let d = f.den;
    while (d % 2 === 0) d /= 2;
    while (d % 5 === 0) d /= 5;
    return d === 1;
  }

  function fmtFrac(f) {
    if (f.den === 1) return String(f.num);
    if (terminates(f)) {
      const sign = f.num < 0 ? "-" : "";
      const absNum = Math.abs(f.num);
      const whole = Math.floor(absNum / f.den);
      let rem = absNum % f.den;
      const digits = [];
      while (rem) {
        rem *= 10;
        digits.push(String(Math.floor(rem / f.den)));
        rem %= f.den;
      }
      return `${sign}${whole}.${digits.join("")}`;
    }
    return `${f.num}/${f.den}`;
  }

  const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  function arithProblem() {
    const kind = pick(["+", "-", "*", "/"]);
    if (kind === "+" || kind === "-") {
      const a = randInt(2, 100);
      const b = randInt(2, 100);
      if (kind === "+") return { text: `${a} + ${b}`, answer: frac(a + b), tol: 0 };
      return { text: `${a + b} - ${a}`, answer: frac(b), tol: 0 };
    }
    const a = randInt(2, 12);
    const b = randInt(2, 100);
    if (kind === "*") return { text: `${a} x ${b}`, answer: frac(a * b), tol: 0 };
    return { text: `${a * b} / ${a}`, answer: frac(b), tol: 0 };
  }

  function optiverProblem() {
    const kind = randInt(0, 6);
    if (kind === 0) {
      const a = randInt(12, 99);
      const b = randInt(12, 99);
      return { text: `${a} x ${b}`, answer: frac(a * b), tol: 0 };
    }
    if (kind === 1) {
      const a = pick([frac(1, 5), frac(1, 4), frac(3, 10), frac(2, 5), frac(3, 5), frac(3, 4), frac(4, 5), frac(3, 2), frac(5, 2), frac(1, 8)]);
      const b = randInt(12, 96);
      return { text: `${fmtFrac(a)} x ${b}`, answer: mulFrac(a, frac(b)), tol: 0 };
    }
    if (kind === 2) {
      const q = frac(randInt(3, 60), pick([1, 1, 2, 4]));
      const d = pick([frac(1, 5), frac(1, 4), frac(2, 5), frac(1, 2), frac(4, 5), frac(4), frac(8), frac(12), frac(3, 2)]);
      return { text: `${fmtFrac(mulFrac(q, d))} / ${fmtFrac(d)}`, answer: q, tol: 0 };
    }
    if (kind === 3) {
      const p = pick([frac(5), frac(10), frac(25, 2), frac(15), frac(20), frac(25), frac(30), frac(40), frac(60), frac(75), frac(80), frac(120), frac(150)]);
      const n = pick([40, 80, 120, 160, 200, 240, 320, 360, 400, 480, 640, 800]);
      return { text: `${fmtFrac(p)}% of ${n}`, answer: mulFrac(p, frac(n, 100)), tol: 0 };
    }
    if (kind === 4) {
      const b = pick([4, 5, 8, 16, 20, 25, 40]);
      const a = randInt(1, b - 1);
      return { text: `${a}/${b} as a decimal`, answer: frac(a, b), tol: 0 };
    }
    if (kind === 5) {
      const a = frac(randInt(100, 9999), 100);
      const b = frac(randInt(100, 9999), 100);
      if (Math.random() < 0.5) return { text: `${fmtFrac(a)} + ${fmtFrac(b)}`, answer: addFrac(a, b), tol: 0 };
      const aVal = a.num / a.den;
      const bVal = b.num / b.den;
      const hi = aVal >= bVal ? a : b;
      const lo = aVal >= bVal ? b : a;
      return { text: `${fmtFrac(hi)} - ${fmtFrac(lo)}`, answer: addFrac(hi, frac(-lo.num, lo.den)), tol: 0 };
    }
    const x = frac(randInt(1, 5), pick([2, 3, 4, 6, 8]));
    const y = frac(randInt(1, 5), pick([2, 3, 4, 6, 8]));
    const op = pick(["+", "x"]);
    const ans = op === "+" ? addFrac(x, y) : mulFrac(x, y);
    const tol = terminates(ans) ? 0 : 1 / 2000;
    return { text: `${x.num}/${x.den} ${op} ${y.num}/${y.den}`, answer: ans, tol };
  }

  class MarketMakingGame {
    constructor() {
      this.n_dice = 4;
      this.sides = 6;
      this.max_width = 4;
      this.p_informed = 0.5;
      this.lot = 10;
      this.dice = Array.from({ length: this.n_dice }, () => randInt(1, this.sides));
      this.revealed = 0;
      this.position = 0;
      this.cash = 0;
      this.trades = [];
      this.history = [];
    }
    get finished() {
      return this.revealed >= this.n_dice;
    }
    get known() {
      return this.dice.slice(0, this.revealed);
    }
    get fairValue() {
      const unknown = this.n_dice - this.revealed;
      return this.known.reduce((a, b) => a + b, 0) + unknown * ((this.sides + 1) / 2);
    }
    get total() {
      return this.dice.reduce((a, b) => a + b, 0);
    }
    quote(bid, ask) {
      if (this.finished) throw new Error("game is over");
      if (!Number.isInteger(bid) || !Number.isInteger(ask)) throw new Error("bid and ask must be integers");
      if (ask - bid < 1 || ask - bid > this.max_width) throw new Error(`width must be between 1 and ${this.max_width}`);
      const fv = this.fairValue;
      const informed = Math.random() < this.p_informed;
      let side = null;
      if (informed) {
        side = this.total > ask ? "sell" : this.total < bid ? "buy" : null;
      } else {
        side = pick(["sell", "buy", null]);
      }
      let trade = null;
      if (side === "sell") {
        this.position -= this.lot;
        this.cash += ask * this.lot;
        trade = { round: this.revealed + 1, side: "sell", price: ask, qty: this.lot, counterparty: informed ? "informed" : "noise" };
      } else if (side === "buy") {
        this.position += this.lot;
        this.cash -= bid * this.lot;
        trade = { round: this.revealed + 1, side: "buy", price: bid, qty: this.lot, counterparty: informed ? "informed" : "noise" };
      }
      if (trade) this.trades.push(trade);
      const event = {
        round: this.revealed + 1,
        bid,
        ask,
        fair_value: fv,
        mid_error: (bid + ask) / 2 - fv,
        trade,
        position: this.position,
        revealed_die: this.dice[this.revealed],
      };
      this.revealed += 1;
      this.history.push(event);
      return event;
    }
    summary() {
      let edge = 0.0;
      for (const h of this.history) {
        if (h.trade) {
          const sign = h.trade.side === "sell" ? 1 : -1;
          edge += sign * (h.trade.price - h.fair_value) * h.trade.qty;
        }
      }
      const pnl = this.cash + this.position * this.total;
      const informed = this.trades.filter((t) => t.counterparty === "informed").length;
      return {
        total: this.total,
        dice: this.dice,
        pnl,
        edge_at_fill: Math.round(edge * 100) / 100,
        adverse_and_inventory: Math.round((pnl - edge) * 100) / 100,
        trades: this.trades.length,
        informed_trades: informed,
        final_position: this.position,
      };
    }
    state() {
      return {
        n_dice: this.n_dice,
        sides: this.sides,
        max_width: this.max_width,
        lot: this.lot,
        revealed: this.known,
        round: Math.min(this.revealed + 1, this.n_dice),
        finished: this.finished,
        position: this.position,
        cash: this.cash,
        history: this.history,
        summary: this.finished ? this.summary() : null,
      };
    }
  }

  // ---------- API router ----------
  async function handleGet(pathname, params) {
    const vault = await getVault();
    const state = loadState();
    const parts = pathname.split("/");
    const route = parts[0];
    const arg = parts.length > 1 ? decodeURIComponent(parts.slice(1).join("/")) : "";

    if (route === "summary") {
      const tracks = state.profile.tracks;
      const trackRows = vault.tracks.map((t) => {
        const ts = trackSummary(vault, state, t);
        return {
          track: t,
          label: vault.track_labels[t],
          readiness: Math.round(ts.readiness * 1000) / 1000,
          solid: ts.solid,
          topics: ts.topics,
          hours_left: Math.round(ts.hours_left * 10) / 10,
          active: tracks.includes(t),
        };
      });
      const sections = [];
      for (const sec of vault.sections) {
        const topics = sec.note_ids.map((id) => vault.notes[id]).filter((n) => n && n.trackable);
        if (!topics.length) continue;
        sections.push({
          folder: sec.folder,
          title: sec.title,
          topics: topics.length,
          written: topics.filter((n) => n.status === "solid" || n.status === "canonical").length,
          readiness: Math.round(weightedReadiness(state, topics) * 1000) / 1000,
        });
      }
      const firms = Object.values(vault.notes)
        .filter((n) => n.type === "firm")
        .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()))
        .map((f) => ({
          id: f.id,
          title: f.title,
          type: f.firm_type,
          readiness: Math.round(firmReadiness(vault, state, f) * 1000) / 1000,
        }))
        .sort((a, b) => b.readiness - a.readiness);
      const start = addDaysISO(todayISO(), -181);
      const activity = {};
      for (const [d, a] of Object.entries(state.activity || {})) {
        if (d >= start) activity[d] = a;
      }
      const best = {};
      for (const d of state.drills || []) {
        best[d.mode] = best[d.mode] === undefined ? d.score : Math.max(best[d.mode], d.score);
      }
      return {
        today: todayISO(),
        profile: state.profile,
        streak: computeStreak(state),
        tracks: trackRows,
        counts: counts(vault, state, tracks),
        queue: dueCards(vault, state, tracks).length,
        next: nextTopics(vault, state, tracks, 6).map(([n, b]) => ({ ...topicRow(state, n), blocked_by: b })),
        sections,
        firms,
        activity,
        best,
        drills: (state.drills || []).slice(-30),
        mastery_labels: MASTERY_LABELS,
        notes: Object.keys(vault.notes).length,
        cards_total: Object.keys(vault.cards).length,
      };
    }

    if (route === "catalog") {
      return {
        sections: vault.sections.map((sec) => ({
          folder: sec.folder,
          title: sec.title,
          library: sec.library,
          private: sec.private,
          notes: sec.note_ids.map((id) => topicRow(state, vault.notes[id])),
          readme: sec.readme,
        })),
        mastery_labels: MASTERY_LABELS,
        tracks: vault.track_labels,
        track_abbr: vault.track_abbr,
      };
    }

    if (route === "note" && arg) {
      const n = resolveNote(vault, arg);
      if (!n) throw new Error(`no note '${arg}'`);
      const doc = await getNoteDoc(n);
      const unlocks = Object.values(vault.notes)
        .filter((m) => (m.prereqs || []).includes(n.id))
        .map((m) => ({ id: m.id, title: m.title }));
      return {
        ...topicRow(state, n),
        meta: doc.meta,
        body: doc.body,
        prereq_rows: (n.prereqs || []).map((p) => ({
          id: p,
          title: vault.notes[p] ? vault.notes[p].title : p,
          mastery: getMastery(state, p),
        })),
        unlocks,
        card_rows: n.card_ids.map((cid) => {
          const s = getCard(state, cid);
          return { id: cid, due: s.due, interval: s.interval };
        }),
        paths: vault.paths,
      };
    }

    if (route === "queue") {
      const limit = Number(params.get("limit") || 50);
      return dueCards(vault, state, state.profile.tracks, limit).map((c) => {
        const sched = getCard(state, c.id);
        return {
          id: c.id,
          prompt: c.prompt,
          answer: c.answer,
          note_id: c.note_id,
          note_title: vault.notes[c.note_id].title,
          new: !sched.due,
          interval: sched.interval,
        };
      });
    }

    if (route === "plan") {
      const tParam = params.get("tiers");
      const tiers = tParam === "core" ? ["core"] : tParam === "no-senior" ? ["core", "advanced"] : ["core", "advanced", "senior"];
      const h = params.get("hours") ? Number(params.get("hours")) : Number(state.profile.hours_per_week || 12);
      const weeks = weeklyPlan(vault, state, state.profile.tracks, h, tiers);
      return {
        hours_per_week: h,
        tiers,
        total_hours: Math.round(weeks.reduce((a, w) => a + w.hours, 0) * 10) / 10,
        weeks: weeks.map((w) => ({
          ...w,
          hours: Math.round(w.hours * 10) / 10,
          topics: w.topics.map((n) => topicRow(state, n)),
        })),
      };
    }

    if (route === "firm" && arg) {
      const f = vault.notes[arg];
      if (!f || f.type !== "firm") throw new Error(`no firm '${arg}'`);
      const doc = await getNoteDoc(f);
      const focus = firmFocus(vault, f)
        .map((n) => topicRow(state, n))
        .sort((a, b) => a.readiness - b.readiness);
      return {
        id: f.id,
        title: f.title,
        type: f.firm_type,
        status: f.status,
        readiness: Math.round(firmReadiness(vault, state, f) * 1000) / 1000,
        focus,
        body: doc.body,
        path: f.path,
        paths: vault.paths,
      };
    }

    if (route === "problems") {
      const mode = params.get("mode") || "arith";
      if (mode !== "arith" && mode !== "optiver") throw new Error(`unknown mode '${mode}'`);
      const n = Math.max(1, Math.min(Number(params.get("n") || 200), 1000));
      const gen = mode === "arith" ? arithProblem : optiverProblem;
      const out = [];
      for (let i = 0; i < n; i++) {
        const p = gen();
        out.push({
          text: p.text,
          num: p.answer.num,
          den: p.answer.den,
          tol: p.tol,
          answer: fmtFrac(p.answer),
        });
      }
      return out;
    }

    throw new Error(`no route /api/${pathname}`);
  }

  async function handlePost(pathname, body) {
    const vault = await getVault();
    const state = loadState();

    if (pathname === "mark") {
      const note = vault.notes[String(body.id)];
      if (!note || !note.trackable) throw new Error("no such topic");
      const level = Number(body.level ?? -1);
      if (!Number.isInteger(level) || level < 0 || level >= MASTERY_LABELS.length) {
        throw new Error(`mastery must be 0-${MASTERY_LABELS.length - 1}`);
      }
      const entry = state.topics[note.id] || { mastery: 0, history: [] };
      entry.mastery = level;
      entry.updated = todayISO();
      entry.history.push([todayISO(), level]);
      state.topics[note.id] = entry;
      bumpActivity(state, "marks");
      saveState(state);
      return topicRow(state, note);
    }

    if (pathname === "grade") {
      const cid = String(body.card);
      const grade = String(body.grade);
      if (!vault.cards[cid]) throw new Error("no such card");
      if (!GRADES.includes(grade)) throw new Error(`grade must be one of ${GRADES.join(", ")}`);
      const next = scheduleCard(getCard(state, cid), grade, todayISO());
      const first = state.cards[cid]?.first || todayISO();
      state.cards[cid] = { ...next, first };
      bumpActivity(state, "reviews");
      saveState(state);
      return next;
    }

    if (pathname === "profile") {
      const tracks = body.tracks;
      if (tracks !== undefined && tracks !== null) {
        if (!Array.isArray(tracks) || !tracks.length || tracks.some((t) => !vault.tracks.includes(t))) {
          throw new Error(`tracks must be a non-empty subset of ${vault.tracks.join(", ")}`);
        }
        state.profile.tracks = [...tracks];
      }
      const hours = body.hours_per_week;
      if (hours !== undefined && hours !== null) {
        if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0 || hours > 100) {
          throw new Error("hours_per_week must be in (0, 100]");
        }
        state.profile.hours_per_week = hours;
      }
      saveState(state);
      return state.profile;
    }

    if (pathname === "drill") {
      const mode = String(body.mode);
      if (mode !== "arith" && mode !== "optiver") throw new Error("unknown drill mode");
      const attempts = Number(body.attempts || 0);
      const correct = Number(body.correct || 0);
      if (!Number.isInteger(attempts) || !Number.isInteger(correct) || correct < 0 || correct > attempts || attempts > 10000) {
        throw new Error("inconsistent drill counts");
      }
      const row = {
        mode,
        at: nowISO(),
        attempts,
        correct,
        seconds: Math.round(Number(body.seconds || 0) * 10) / 10,
        score: Math.round(correct * 100) / 100,
      };
      state.drills.push(row);
      bumpActivity(state, "drills");
      saveState(state);
      return row;
    }

    if (pathname === "mm/new") {
      if (games.size >= MAX_GAMES) {
        games.delete(games.keys().next().value);
      }
      const gid = Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
      const g = new MarketMakingGame();
      games.set(gid, g);
      return { game: gid, state: g.state() };
    }

    if (pathname === "mm/quote") {
      const gid = String(body.game);
      const g = games.get(gid);
      if (!g) throw new Error("unknown or expired game");
      const event = g.quote(Number(body.bid), Number(body.ask));
      if (g.finished) {
        const s = g.summary();
        state.drills.push({
          mode: "mm",
          at: nowISO(),
          attempts: s.trades,
          correct: s.trades - s.informed_trades,
          seconds: 0,
          score: Math.round(s.pnl * 100) / 100,
          summary: s,
        });
        bumpActivity(state, "drills");
        saveState(state);
        games.delete(gid);
      }
      return { event, state: g.state() };
    }

    throw new Error(`no route /api/${pathname}`);
  }

  global.QP_STATIC_API = {
    async call(path, body) {
      const [pathname, query = ""] = String(path).split("?");
      const params = new URLSearchParams(query);
      if (body === undefined) return handleGet(pathname, params);
      return handlePost(pathname, body);
    },
    exportState() {
      const state = loadState();
      const blob = new Blob([JSON.stringify(state, null, 2) + "\n"], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "state.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
    importState(jsonText) {
      const parsed = JSON.parse(jsonText);
      const normalized = normalizeState(parsed);
      saveState(normalized);
      return normalized;
    },
  };
})(typeof window !== "undefined" ? window : globalThis);
