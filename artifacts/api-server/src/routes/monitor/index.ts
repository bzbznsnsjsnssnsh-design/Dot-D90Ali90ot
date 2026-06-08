import { Router, type IRouter } from "express";
import { getTranslationLogs, clearTranslationLogs } from "../translate/translation-logs.js";

const router: IRouter = Router();

// GET /api/monitor/logs — returns last 500 translation log entries
router.get("/monitor/logs", (_req, res) => {
  res.json({ logs: getTranslationLogs() });
});

// DELETE /api/monitor/logs — clear all logs
router.delete("/monitor/logs", (_req, res) => {
  clearTranslationLogs();
  res.json({ success: true });
});

export default router;
