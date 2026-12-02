require("dotenv").config();
const { createApp } = require("./app");

const port = Number(process.env.PORT) || 3000;
const app = createApp();

const server = app.listen(port, () => {
  console.log(`duck-api listening on http://localhost:${port}`);
});

function shutdown(signal) {
  return () => {
    console.log(`\n${signal} received, draining...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
}

process.on("SIGINT", shutdown("SIGINT"));
process.on("SIGTERM", shutdown("SIGTERM"));
