import mongoose, { Document, Schema, Model } from "mongoose";

// Allow actual file format extensions used by the conversion service
export const supportedFormats = [
  "pdf",
  "docx",
  "doc",
  "xlsx",
  "xls",
  "pptx",
  "ppt",
  "html",
  "txt",
  "csv",
  "json",
  "md",
] as const;

export type FileFormat = (typeof supportedFormats)[number];

export interface IConversion extends Document {
  userId: mongoose.Types.ObjectId;
  fileName: string;
  fromFormat: FileFormat;
  toFormat: FileFormat;
  size: number;
  status: string;
  convertedAt: Date;
  createdAt: Date;
  formattingFallback?: boolean;
  pageImages?: boolean;
  recognizedScans?: boolean;
  downloadUrl: string;
  storageKey?: string;
  requestId?: string;
  usageBucket?: string;
}

const conversionSchema = new Schema<IConversion>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    fileName: { type: String, required: true, trim: true },
    fromFormat: { type: String, enum: supportedFormats, required: true },
    toFormat: { type: String, enum: supportedFormats, required: true },
    size: { type: Number, required: true },
    status: { type: String, default: "completed" },
    convertedAt: { type: Date, default: Date.now },
    downloadUrl: { type: String, required: true },
    storageKey: { type: String },
    requestId: { type: String },
    usageBucket: { type: String },
    formattingFallback: { type: Boolean },
    pageImages: { type: Boolean },
    recognizedScans: { type: Boolean },
  },
  { timestamps: true }
);

conversionSchema.index({ userId: 1, createdAt: -1, _id: -1 });
conversionSchema.index({ userId: 1, requestId: 1 }, {
  unique: true, partialFilterExpression: { requestId: { $type: "string" } },
});

const Conversion: Model<IConversion> = mongoose.model<IConversion>(
  "Conversion",
  conversionSchema
);

export default Conversion;
