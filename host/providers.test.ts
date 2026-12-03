import { expect, it } from "vitest";
import {
  REMOTE_PROVIDERS,
  isRemoteProvider,
  requireHostDescriptor,
} from "../src/features/connections/model/protocol";
import { hostProviders } from "./providers";
import { HARNESSES } from "../src/features/sessions/model/session";

it("exposes every local harness through the remote host contract", () => {
  expect(Object.keys(hostProviders).sort()).toEqual(
    [...REMOTE_PROVIDERS].sort(),
  );
  expect([...REMOTE_PROVIDERS].sort()).toEqual([...HARNESSES].sort());
  for (const provider of REMOTE_PROVIDERS) {
    expect(isRemoteProvider(provider)).toBe(true);
    expect(hostProviders[provider].send).toBeTypeOf("function");
    expect(hostProviders[provider].cancel).toBeTypeOf("function");
    expect(hostProviders[provider].bind).toBeTypeOf("function");
    expect(hostProviders[provider].approve).toBeTypeOf("function");
  }
  expect(
    requireHostDescriptor({
      protocolVersion: 1,
      environmentId: "host",
      name: "fixture",
      providers: [...REMOTE_PROVIDERS],
      capabilities: [],
    }).providers,
  ).toHaveLength(REMOTE_PROVIDERS.length);
});

it("wires hermes, pi, and omp question handlers and cursor/grok session approvals", () => {
  const skipped = { kind: "skipped" as const };
  for (const provider of ["hermes", "pi", "omp"] as const) {
    expect(() =>
      hostProviders[provider].answer("nonexistent-session", 1, skipped),
    ).not.toThrow();
  }
  for (const provider of ["fx", "devin"] as const) {
    expect(() =>
      hostProviders[provider].answer("nonexistent-session", 1, skipped),
    ).toThrow("does not support questions");
  }
  for (const provider of ["cursor", "grok"] as const) {
    expect(() =>
      hostProviders[provider].approve("nonexistent-session", 1, "session"),
    ).not.toThrow();
    expect(() =>
      hostProviders[provider].approve("nonexistent-session", 1, "allow"),
    ).not.toThrow();
    expect(() =>
      hostProviders[provider].approve("nonexistent-session", 1, "deny"),
    ).not.toThrow();
  }
});
