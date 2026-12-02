const { DuckClient, DuckError } = require("./src/duckClient");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const c = new DuckClient();
  let models;
  try {
    models = await c.models();
  } catch (e) {
    console.log("MODELS FAILED:", e.message);
    process.exit(1);
  }
  const ids = models.map((m) => m.id).filter(Boolean);
  console.log("Testing", ids.length, "models\n");

  const results = [];
  for (const id of ids) {
    const started = Date.now();
    try {
      const text = await c.chat(id, [{ role: "user", content: "Reply with exactly: ok" }]);
      const ms = Date.now() - started;
      const ok = text.trim().length > 0;
      results.push({ id, ok, status: 200, ms, text: text.trim().slice(0, 60) });
      console.log(`OK    ${id.padEnd(24)} ${ms}ms  "${text.trim().slice(0, 50)}"`);
    } catch (e) {
      const ms = Date.now() - started;
      const status = e instanceof DuckError ? e.status : null;
      results.push({ id, ok: false, status, ms, error: e.message.slice(0, 120) });
      console.log(`FAIL  ${id.padEnd(24)} ${status || "-"}  ${e.message.slice(0, 90)}`);
    }
    await sleep(5000);
  }

  const good = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);
  console.log("\n=== SUMMARY ===");
  console.log(`WORKING (${good.length}): ${good.map((r) => r.id).join(", ") || "none"}`);
  console.log(`FAILING (${bad.length}):`);
  for (const r of bad) console.log(`  - ${r.id}: ${r.status || "?"} ${r.error || ""}`);

  require("fs").writeFileSync(
    "/data/data/com.termux/files/usr/tmp/duck_model_sweep.json",
    JSON.stringify(results, null, 2)
  );
})();
