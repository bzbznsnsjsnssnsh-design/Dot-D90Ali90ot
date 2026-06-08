import { Router, type IRouter } from "express";
import healthRouter from "./health";
import translateRouter from "./translate/index.js";
import agentRouter from "./agent/index.js";
import monitorRouter from "./monitor/index.js";

const router: IRouter = Router();

router.use(healthRouter);
router.use(translateRouter);
router.use(agentRouter);
router.use(monitorRouter);

export default router;
