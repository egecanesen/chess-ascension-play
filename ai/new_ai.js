// The trained AI in the browser. This file is loaded twice: by the page (scripts/new_ai.gd adds it unless the
// address says ?ai=old), and as a worker, a thread of its own, so the game never waits while the AI thinks.
// The page talks to it through window.newAI:
//   newAI.state            "loading", "ready" or "failed: <why>"
//   newAI.ask(id, json)    a position (see scripts/new_ai.gd); newAI.answer turns into {"id", "move", ...} as text
(function () {
	"use strict";
	const BUDGET = 700;               // milliseconds a move may take
	const LEAST = 32, MOST = 400;     // positions the network looks at per move, whatever the speed of the device
	const SLOWEST = 60;               // milliseconds per position; on a slower device the usual AI plays

	if (typeof document !== "undefined") {  // ---------- the page ----------
		if (window.newAI) return;
		const me = window.newAI = { state: "loading", answer: "", info: "", ask() {} };
		const fail = why => { me.state = "failed: " + why; console.warn("New AI " + me.state); };
		try {
			const w = new Worker(document.currentScript.src);
			w.onerror = e => fail(e.message || "the worker did not start");
			w.onmessage = e => {
				if (e.data.failed) return fail(e.data.failed);
				if (e.data.ready) { me.info = e.data.ready; me.state = "ready"; console.log("New AI ready: " + me.info); return; }
				me.answer = JSON.stringify(e.data);
			};
			me.ask = (id, json) => { me.answer = ""; w.postMessage({ id, json }); };
		} catch (e) { fail(String(e)); }
		return;
	}

	// ---------- the worker ----------
	let ai = null, speed = 10;  // speed: milliseconds per position, measured

	const KING = { w: "5", b: "11" };
	// ChessEngine._position_key(): 64 squares, side to move, castling rights, en-passant square, number of craters
	function row(key, half, d, count) {
		const t = key.split(","), r = new Int8Array(72);
		for (let s = 0; s < 64; s++) r[s] = t[s] === "." ? 0 : +t[s] + 1;
		if (!t.includes(KING.w) || !t.includes(KING.b)) return null;
		r[64] = t[64] === "b" ? 1 : 0;
		for (let i = 0; i < 4; i++) if (t[65][i] === "1") r[65] |= 1 << i;
		const x = parseInt(t[66].slice(1)), y = parseInt(t[67]);
		r[66] = x < 0 ? -1 : y * 8 + x;
		r[67] = d.lone; r[68] = d.stale; r[69] = d.immune;
		r[70] = Math.min(half, 127);
		r[71] = count;
		return r;
	}

	function think(d) {
		const craters = key => key.split(",")[68] || "";
		const rows = [row(d.now, d.half, d, Math.max(0, (d.seen[d.now] || 0) - 1))];
		for (const key in d.seen) if (key !== d.now && craters(key) === craters(d.now)) rows.push(row(key, 0, d, d.seen[key]));
		const good = rows.filter(r => r);
		if (!rows[0]) return { move: -1 };
		const at = ai.ai_memory(good.length * 72);
		good.forEach((r, i) => new Int8Array(ai.memory.buffer, at + i * 72, 72).set(r));
		let low = 0, high = 0;
		for (const s of d.blocked) if (s < 32) low |= 1 << s; else high |= 1 << (s - 32);
		const looks = d.looks || Math.max(LEAST, Math.min(MOST, Math.floor(BUDGET / speed)));
		const start = performance.now();
		const move = ai.ai_think(at, good.length, low, high, looks), took = performance.now() - start, judged = ai.ai_looks();
		if (judged >= 16) speed = speed * 0.5 + took / judged * 0.5;
		return { move, took: Math.round(took), looks, judged, win: ai.ai_win() };
	}

	async function load() {
		const file = async name => {
			const r = await fetch(name);  // next to this file
			if (!r.ok) throw new Error(name + " is missing (" + r.status + ")");
			return r.arrayBuffer();
		};
		const [code, numbers] = await Promise.all([file("new_ai.wasm"), file("new_ai.bin")]);
		const module = await WebAssembly.compile(code);
		// the C++ library asks for a few system calls (printing, the end of the program) that never happen here
		const imports = {};
		for (const i of WebAssembly.Module.imports(module)) (imports[i.module] ||= {})[i.name] = () => 0;
		ai = (await WebAssembly.instantiate(module, imports)).exports;
		ai._initialize?.();
		const at = ai.ai_memory(numbers.byteLength);
		new Uint8Array(ai.memory.buffer, at, numbers.byteLength).set(new Uint8Array(numbers));
		if (!ai.ai_load(at, numbers.byteLength)) throw new Error("new_ai.bin does not fit");
		// short searches: the first warms up, the others are the measurement
		const start = "9,7,8,10,11,8,7,9,6,6,6,6,6,6,6,6," + ".,".repeat(32) + "0,0,0,0,0,0,0,0,3,1,2,4,5,2,1,3,b,1111,(-1, -1)";
		const plain = { now: start, half: 0, seen: {}, blocked: [], lone: 1, stale: 1, immune: -1 };
		speed = BUDGET / LEAST;
		think(plain);
		for (let i = 0; i < 4; i++) {  // the page may be busy starting the game: the best of a few tries counts
			const again = think(plain);
			speed = i ? Math.min(speed, again.took / again.judged) : again.took / again.judged;
			if (speed < SLOWEST / 4) break;
			await new Promise(go => setTimeout(go, 500));
		}
		if (speed > SLOWEST) throw new Error("this device is too slow, " + Math.round(speed) + " ms per position");
		return `round ${ai.ai_round()}, ${speed.toFixed(1)} ms per position, ${Math.max(LEAST, Math.min(MOST, Math.floor(BUDGET / speed)))} positions per move`;
	}

	const loaded = load().then(ready => postMessage({ ready }), e => { postMessage({ failed: String(e.message || e) }); });
	onmessage = async e => {
		await loaded;
		if (!ai) return;
		let answer;
		try { answer = think(JSON.parse(e.data.json)); } catch (err) { answer = { move: -1, error: String(err) }; }
		postMessage({ id: e.data.id, ...answer });
	};
})();
