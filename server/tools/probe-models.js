const { DuckClient, DuckError } = require("./src/duckClient");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const ids = process.argv.slice(2);
  const c = new DuckClient();
  for (const id of ids) {
    const started = Date.now();
    try {
      const text = await c.chat(id, [{ role: "user", content: "Reply with exactly: ok" }]);
      console.log(`OK    ${id.padEnd(24)} ${Date.now() - started}ms  "${text.trim().slice(0, 50)}"`);
    } catch (e) {
      const status = e instanceof DuckError ? e.status : null;
      console.log(`FAIL  ${id.padEnd(24)} ${status || "-"}  ${e.message.slice(0, 120)}`);
    }
    await sleep(12000);
  }
})();
