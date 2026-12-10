import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";

export const generateToken = (userId: string, sessionVersion = 0): string => {
  const secret = process.env.JWT_SECRET as string;
  return jwt.sign({ id: userId, sessionVersion }, secret, { expiresIn: "1d", jwtid: randomUUID() });
};

export default generateToken;
