import prisma from "../db.server";

/**
 * Health check for Docker (`HEALTHCHECK` in the Dockerfile, `docker compose up --wait`).
 * Public and unauthenticated; it only reports whether the server is up and the session
 * database is reachable with its migrations applied.
 */
export const loader = async () => {
  try {
    await prisma.session.count();
    return new Response("ok", { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[healthz] session database unavailable:", err);
    return new Response("database unavailable", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
};
