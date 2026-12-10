import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import TokenBlacklist from "../models/TokenBlacklist"; // 👈 make sure path is correct
import User from "../models/User";
import { Types } from "mongoose";

interface DecodedUser {
  id: string;
  iat?: number;
  exp?: number;
  sessionVersion?: number;
}

export type AuthenticatedRequest<P = Request["params"]> = Request<P> & {
  user: string;
  accountRoleId?: Types.ObjectId;
  accountSessionVersion: number;
};

const auth = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({ message: "No token provided" });
      return;
    }
    const token = authHeader.split(" ")[1];
    //  1. Check if token is blacklisted
    const blacklisted = await TokenBlacklist.findOne({ token });
    if (blacklisted) {
      res
        .status(401)
        .json({ message: "Token has been invalidated. Please log in again." });
      return;
    }

    //  2. Verify the token
    const secret = process.env.JWT_SECRET as string;
    const decoded = jwt.verify(token, secret) as DecodedUser;
    if (!Types.ObjectId.isValid(decoded.id)) {
      res.status(401).json({ message: "Invalid session." });
      return;
    }
    const account = await User.findById(decoded.id).select("roleId +suspendedAt +sessionVersion +ownerSignupPending +signupEmail").lean();
    if (!account || account.suspendedAt || account.ownerSignupPending || account.signupEmail ||
        (account.sessionVersion ?? 0) !== (decoded.sessionVersion ?? 0)) {
      res.status(401).json({ message: "Your session has ended. Sign in again." });
      return;
    }
    const authenticated = req as AuthenticatedRequest;
    authenticated.user = decoded.id;
    authenticated.accountRoleId = account.roleId;
    authenticated.accountSessionVersion = account.sessionVersion ?? 0;

    next();
  } catch (error) {
    console.error("Auth middleware error:", error);
    res.status(401).json({ message: "Invalid or expired token" });
  }
};

export default auth;
