import "dotenv/config";
import { startApplication } from "./app.js";
import { logger } from "./logger.js";
import { prisma } from "./db.js";

try {
  await startApplication();
} catch (error) {
  logger.fatal({ err: error }, "Application startup failed");
  await prisma.$disconnect();
  process.exitCode = 1;
}
