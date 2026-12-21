const env = require("./backend/src/config/env");
const app = require("./backend/src/app");
const prisma = require("./backend/src/config/prisma");
const {
  startMaintenanceScheduler,
  stopMaintenanceScheduler,
} = require("./backend/src/jobs/maintenanceScheduler");

const PORT = env.PORT || 5000;

const server = app.listen(PORT, () => {
  console.log(`AddisVenuX API running in ${env.NODE_ENV} mode on port ${PORT}`);
  if (process.env.ENABLE_MAINTENANCE_SCHEDULER !== "false") {
    startMaintenanceScheduler();
  }
});

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`[Server] Received ${signal}. Shutting down gracefully...`);

  await stopMaintenanceScheduler();
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
