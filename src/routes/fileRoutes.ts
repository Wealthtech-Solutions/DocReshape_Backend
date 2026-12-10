import express from "express";
import { downloadConvertedFile, getUserConversions, deleteConversion } from "../controllers/fileController";
import auth from "../middleware/authMiddleware";

const router = express.Router();

router.get("/download/id/:id", auth, downloadConvertedFile);
router.get("/download/:fileName", auth, downloadConvertedFile);
router.get("/history", auth, getUserConversions);
router.delete("/delete/:id", auth, deleteConversion);

export default router;
