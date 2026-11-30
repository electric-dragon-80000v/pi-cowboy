/**
 * configured-template.test.ts — The rule both template settings share: a
 * configured value names a template file only when that file exists, and a
 * value that resolves nothing is reported as the built-in default takes over.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configuredDefault,
  configuredTemplateFallback,
  configuredTemplatePath,
  findTemplate,
} from "../src/templates/configured-template.js";

describe("configuredTemplatePath", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function write(name = "pure.toml"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cowboy-cfg-target-"));
    dirs.push(dir);
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'name = "pure"\n');
    return file;
  }

  it("names an existing absolute .toml file", async () => {
    const file = write();

    await expect(configuredTemplatePath(file)).resolves.toBe(file);
  });

  it("expands a home-relative path", async () => {
    const file = write();

    await expect(
      configuredTemplatePath(`~/${path.relative(os.homedir(), file)}`),
    ).resolves.toBe(file);
  });

  it("is no file target for a bare name", async () => {
    await expect(
      configuredTemplatePath("pure-orchestrator"),
    ).resolves.toBeUndefined();
  });

  it("is no file target for a relative path", async () => {
    await expect(
      configuredTemplatePath("../pure.toml"),
    ).resolves.toBeUndefined();
  });

  it("is no file target for a path that is not a template", async () => {
    await expect(
      configuredTemplatePath(write("pure.json")),
    ).resolves.toBeUndefined();
  });

  it("is no file target for a missing file", async () => {
    await expect(
      configuredTemplatePath("/definitely/not/here.toml"),
    ).resolves.toBeUndefined();
  });

  it("is no file target for a directory", async () => {
    const nested = path.join(path.dirname(write()), "nested.toml");
    fs.mkdirSync(nested);

    await expect(configuredTemplatePath(nested)).resolves.toBeUndefined();
  });
});

describe("findTemplate", () => {
  const entries = new Map([
    ["Twin", "capital"],
    ["twin", "lower"],
    ["unique", "u"],
  ]);

  it("prefers the exact name", () => {
    expect(findTemplate(entries, "Twin")).toBe("capital");
    expect(findTemplate(entries, "twin")).toBe("lower");
  });

  it("answers a single case-insensitive match", () => {
    expect(findTemplate(entries, "UNIQUE")).toBe("u");
  });

  it("refuses to guess between names differing only by case", () => {
    expect(findTemplate(entries, "TWIN")).toBeUndefined();
  });

  it("answers nothing for an unknown name", () => {
    expect(findTemplate(entries, "nope")).toBeUndefined();
  });
});

describe("configuredTemplateFallback", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function write(): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-cowboy-cfg-fallback-"),
    );
    dirs.push(dir);
    const file = path.join(dir, "pure.toml");
    fs.writeFileSync(file, 'name = "pure"\n');
    return file;
  }

  /** A file reads as one template whose config is its name. */
  const read = async () => ({
    kind: "loaded" as const,
    template: { name: "pure" },
  });

  function options(configured: string | undefined) {
    return {
      configured,
      names: new Map([["registered", "registered"]]),
      label: "orchestrator",
      fileNoun: "orchestrator",
      fallbackName: "default",
      read,
      config: (template: { name: string }) => template.name,
    };
  }

  it("keys the file's config by the configured value", async () => {
    const file = write();

    const fallback = await configuredTemplateFallback(options(file));

    expect([...fallback]).toEqual([[file, "pure"]]);
  });

  it("leaves a registered name alone without reading a file", async () => {
    const readSpy = vi.fn(read);

    const fallback = await configuredTemplateFallback({
      ...options("registered"),
      read: readSpy,
    });

    expect(fallback.size).toBe(0);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("trims the value before matching it as a name", async () => {
    const fallback = await configuredTemplateFallback(
      options("  registered  "),
    );

    expect(fallback.size).toBe(0);
  });

  it("reports nothing for a blank value", async () => {
    const notify = vi.fn();

    const fallback = await configuredTemplateFallback({
      ...options("   "),
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("reports the fallback when the value names no file", async () => {
    const notify = vi.fn();

    const fallback = await configuredTemplateFallback({
      ...options("/definitely/not/here.toml"),
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).toHaveBeenCalledWith(
      'Selected orchestrator "/definitely/not/here.toml" could not be found. Falling back to default.',
      "warning",
    );
  });

  it("reports a refused file once, with its reason, and not the fallback", async () => {
    const file = write();
    const notify = vi.fn();

    const fallback = await configuredTemplateFallback({
      ...options(file),
      read: async () => ({ kind: "refused" as const, reason: "is broken" }),
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain(
      `Default orchestrator file ${file} is broken; spawns use "default".`,
    );
  });

  it("reports a template its registry refuses, once", async () => {
    const file = write();
    const notify = vi.fn();

    const fallback = await configuredTemplateFallback({
      ...options(file),
      refuse: () => "was skipped: no such harness",
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain("was skipped: no such harness");
  });

  it("does not report the fallback's own name", async () => {
    const notify = vi.fn();

    const fallback = await configuredTemplateFallback({
      ...options("default"),
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("configuredDefault", () => {
  const resolve = (value: string) =>
    value === "known" ? "known-config" : undefined;

  it("uses the configured value's own answer", () => {
    const notify = vi.fn();

    expect(
      configuredDefault({
        configured: "known",
        resolve,
        fallback: "fallback",
        label: "orchestrator",
        fallbackName: "default",
        notify,
      }),
    ).toBe("known-config");
    expect(notify).not.toHaveBeenCalled();
  });

  it("reports the built-in default a selected value fell back to", () => {
    const notify = vi.fn();

    expect(
      configuredDefault({
        configured: "ghost",
        resolve,
        fallback: "fallback",
        label: "orchestrator",
        fallbackName: "default",
        notify,
      }),
    ).toBe("fallback");
    expect(notify).toHaveBeenCalledWith(
      'Selected orchestrator "ghost" could not be found. Falling back to default.',
      "warning",
    );
  });

  it("reports nothing for an unset value, or the fallback's own name", () => {
    const notify = vi.fn();
    const options = {
      resolve: () => undefined,
      fallback: "fallback",
      label: "agent type",
      fallbackName: "general-purpose",
      notify,
    };

    expect(configuredDefault({ ...options, configured: undefined })).toBe(
      "fallback",
    );
    expect(
      configuredDefault({ ...options, configured: "general-purpose" }),
    ).toBe("fallback");
    expect(notify).not.toHaveBeenCalled();
  });
});
