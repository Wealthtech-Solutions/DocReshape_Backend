import { Request, Response, NextFunction } from "express";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Types, FilterQuery } from "mongoose";
import Conversion, { supportedFormats, FileFormat, IConversion } from "../models/Conversion";
import { convertedDir } from "../config/conversionStorage";

function escapeRegex(value: string) {
  return value.replace(/[.*+?^$${}()|[\]\\]/g, "\\$&");
}

function legacyFileQuery(fileName: string) {
  return { storageKey: { $exists: false }, downloadUrl: new RegExp("/download/" + escapeRegex(fileName) + "$", "i") };
}

function fileKey(conversion: IConversion) {
  return conversion.storageKey ?? conversion.downloadUrl.split("/").pop() ?? "";
}

function validFileKey(key: string) {
  return key !== "" && key !== "." && key !== ".." && !/[\\/:\x00-\x1f]/.test(key);
}

function outputName(fileName: string, format: FileFormat) {
  const base = path.win32.basename(fileName, path.win32.extname(fileName));
  return `${base}_converted.${format}`;
}

export const downloadConvertedFile = async (req: Request, res: Response, next: NextFunction) => {
  const userId = (req as any).user;
  const id = req.params.id;
  const name = req.params.fileName;
  if (id ? !Types.ObjectId.isValid(id) : !validFileKey(name)) {
    return res.status(404).json({ error: "File not found" });
  }

  const conversion = await Conversion.findOne(
    id ? { _id: id, userId } : { ...legacyFileQuery(name), userId },
  );
  if (!conversion) return res.status(404).json({ error: "File not found" });

  const key = fileKey(conversion);
  if (!validFileKey(key) || (!conversion.storageKey && await Conversion.exists({
    ...legacyFileQuery(key), userId: { $ne: userId },
  }))) {
    return res.status(404).json({ error: "File not found" });
  }

  res.set("Cache-Control", "private, no-store");
  res.download(key, outputName(conversion.fileName, conversion.toFormat), {
    root: convertedDir,
    dotfiles: "allow",
  }, (error) => {
    if (!error) return;
    if (res.headersSent) return next(error);
    res.status(404).json({ error: "File not found" });
  });
};

export const getUserConversions = async (req: Request, res: Response) => {
  res.set("Cache-Control", "private, no-store");
  const userId = (req as any).user;
  const { limit, cursor, search, format } = req.query;
  if (limit === undefined && cursor === undefined && search === undefined && format === undefined) {
    return res.json(await Conversion.find({ userId }).sort({ createdAt: -1 }));
  }

  const pageSize = limit === undefined ? 20 : Number(limit);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50 ||
      (search !== undefined && (typeof search !== "string" || search.length > 120))) {
    return res.status(400).json({ error: "Invalid history filters." });
  }

  const filter: FilterQuery<IConversion> = { userId };
  if (typeof search === "string" && search.trim()) {
    filter.fileName = new RegExp(escapeRegex(search.trim()), "i");
  }
  if (format !== undefined) {
    if (typeof format !== "string" || !supportedFormats.some((supported) => supported === format)) {
      return res.status(400).json({ error: "Unknown output format." });
    }
    filter.toFormat = format;
  }
  if (cursor !== undefined) {
    const match = typeof cursor === "string" && /^(\d{1,15}):([a-f\d]{24})$/i.exec(cursor);
    if (!match) return res.status(400).json({ error: "Invalid history cursor." });

    const date = new Date(Number(match[1]));
    const id = new Types.ObjectId(match[2]);
    filter.$or = [{ createdAt: { $lt: date } }, { createdAt: date, _id: { $lt: id } }];
  }

  const rows = await Conversion.find(filter)
    .sort({ createdAt: -1, _id: -1 }).limit(pageSize + 1).lean();
  const items = rows.slice(0, pageSize);
  const last = items.at(-1);
  const nextCursor = rows.length > pageSize && last
    ? last.createdAt.getTime() + ":" + last._id
    : null;
  return res.json({ items, nextCursor });
};

export const deleteConversion = async (req: Request, res: Response) => {
  const userId = (req as any).user;
  const { id } = req.params;
  if (!Types.ObjectId.isValid(id)) return res.status(404).json({ error: "Conversion not found" });

  const conversion = await Conversion.findOne({ _id: id, userId });
  if (!conversion) return res.status(404).json({ error: "Conversion not found" });
  const key = fileKey(conversion);
  const legacy = conversion.storageKey ? undefined : legacyFileQuery(key);

  // Old records could point at a file overwritten by another account.
  if (legacy && await Conversion.exists({ ...legacy, userId: { $ne: userId } })) {
    return res.status(409).json({ error: "This older conversion shares a stored filename and cannot be removed safely." });
  }

  if (validFileKey(key) && (!legacy || !await Conversion.exists({ ...legacy, _id: { $ne: id } }))) {
    try {
      await rm(path.join(convertedDir, key), { force: true });
    } catch {
      return res.status(500).json({ error: "The older stored file could not be removed. Retry this action." });
    }
  }
  await Conversion.deleteOne({ _id: id, userId });
  res.json({ message: "Conversion deleted successfully" });
};
