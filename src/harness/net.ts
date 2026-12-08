// Node-only DNS lookup for safeFetch, so hostnames pointing at private addresses are refused.
import { lookup } from "node:dns/promises";

export const nodeResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);
