import { setImmediate as immediate } from "node:timers/promises";

export const settle = () => immediate();
export const response200 = (records) => ({ status: 200, body: { accepted: records.length, duplicates: 0 } });
export const config = {
    baseUrl: "https://api.gameanalytics.com/v2",
    gameId: "Capybara",
    environment: "production",
    gameVersion: "1.0.0",
    platform: "tiktok",
    ingestToken: "",
};

let nextId = 0;
export function fakePlatform(options = {}) {
    const clock = { wall: options.now ?? Date.parse("2026-11-19T04:00:00Z"), monotonic: 0 };
    const storage = options.storage || new Map();
    const calls = [],
        diagnostics = [];
    let online = true;
    const timers = new Set();
    const adapter = {
        storage: { get: (key) => storage.get(key) ?? null, set: (key, value) => storage.set(key, value) },
        now: () => clock.wall,
        monotonicNow: () => clock.monotonic,
        createId: options.id || (() => "test-" + ++nextId),
        schedule(callback, delay) {
            const timer = { callback, at: clock.monotonic + delay };
            timers.add(timer);
            return () => timers.delete(timer);
        },
        random: () => 1,
        isOnline: () => online,
        deviceInfo: options.deviceInfo,
        log: (code) => diagnostics.push(code),
        async request(request) {
            const batch = JSON.parse(request.body);
            calls.push({ ...request, batch });
            return options.request ? options.request(request, batch, calls.length) : response200(batch.events);
        },
    };
    function elapse(ms) {
        clock.wall += ms;
        clock.monotonic += ms;
    }
    async function advance(ms) {
        await settle();
        const target = clock.monotonic + ms;
        for (;;) {
            const next = [...timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
            if (!next) break;
            timers.delete(next);
            elapse(Math.max(0, next.at - clock.monotonic));
            next.callback();
            await settle();
        }
        elapse(Math.max(0, target - clock.monotonic));
        await settle();
    }
    return {
        adapter,
        storage,
        clock,
        calls,
        diagnostics,
        advance,
        elapse,
        setOnline(value) {
            online = value;
        },
        records: () => calls.flatMap((call) => call.batch.events),
        persisted: () => [...storage.entries()].filter(([key]) => key.includes(":queue:")).flatMap(([, value]) => JSON.parse(value)),
    };
}
