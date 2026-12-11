const jwt = require("jsonwebtoken");
const config = require("../config");

function sign(user) {
  return jwt.sign({ sub: user.id, email: user.email, role: user.role }, config.jwtSecret || "development-only-secret", { expiresIn: "7d" });
}
function requireAuth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  try {
    if (!token) throw new Error("Missing token");
    req.user = jwt.verify(token, config.jwtSecret || "development-only-secret");
    next();
  } catch {
    res.status(401).json({ error: "Please sign in again." });
  }
}
module.exports = { sign, requireAuth };
