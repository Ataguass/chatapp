const prismaUnavailable = new Set(["P1000", "P1001", "P1002", "P1008", "P1017", "P2024", "P2037"]);
const postgresUnavailable = new Set(["08001", "08003", "08006", "53300", "57P01", "57P02", "57P03"]);

export function isDependencyFailure(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const { code, errorCode, meta } = error as { code?: string; errorCode?: string; meta?: { code?: string } };
  return prismaUnavailable.has(code ?? errorCode ?? "") ||
    (code === "P2010" && postgresUnavailable.has(meta?.code ?? ""));
}
