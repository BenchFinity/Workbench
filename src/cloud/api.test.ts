import { describe, expect, it, vi } from "vitest";
import { DESIGN_SCHEMA_VERSION, type BaseplateDesign } from "../design";
import { deriveLayout } from "../geometry/layout";
import { FACTORY_DEFAULTS } from "../settings";
import {
  BenchfinityApiClient,
  computeDesignInputHash,
  parseCloudDesign,
  slugify,
  toServerExportFormat,
  type CloudWorkspace,
} from "./api";

const SAMPLE_DESIGN: BaseplateDesign = {
  schemaVersion: DESIGN_SCHEMA_VERSION,
  selectedPrinterId: "bambu-x1-p1-a1",
  input: {
    ...FACTORY_DEFAULTS.design.input,
    projectName: "Top Drawer",
    finishedWidth: 420,
    finishedDepth: 294,
    finishedUnit: "mm",
    bedWidth: 256,
    bedDepth: 256,
    bedUnit: "mm",
    includeMagnets: true,
    openBottom: false,
  },
};

describe("Benchfinity Server Cloud API client", () => {
  it("computes deterministic SHA-256 input hashes and maps export formats", async () => {
    const h1 = await computeDesignInputHash(SAMPLE_DESIGN);
    const h2 = await computeDesignInputHash({ ...SAMPLE_DESIGN, input: { ...SAMPLE_DESIGN.input } });
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);

    expect(toServerExportFormat("3mf", 1)).toBe("THREE_MF");
    expect(toServerExportFormat("mesh", 1)).toBe("STL");
    expect(toServerExportFormat("mesh", 4)).toBe("ZIP");
    expect(slugify("My Drawer #1!", "fallback")).toBe("my-drawer-1");
  });

  it("restores BaseplateDesign from designInputJson and falls back to structured columns", () => {
    const fromJson = parseCloudDesign({
      id: 10,
      accountId: 1,
      systemId: 2,
      name: "Top Drawer",
      status: "ACTIVE",
      finishedWidth: 420,
      finishedDepth: 294,
      finishedUnit: "MM",
      cellSizeMm: 42,
      printMarginMm: 5,
      includeMagnets: true,
      openBottom: false,
      designInputJson: JSON.stringify(SAMPLE_DESIGN),
    });
    expect(fromJson).toEqual(SAMPLE_DESIGN);

    const fromColumns = parseCloudDesign(
      {
        id: 11,
        accountId: 1,
        systemId: 2,
        printerProfileId: 7,
        name: "Admin Created Drawer",
        status: "ACTIVE",
        finishedWidth: 16,
        finishedDepth: 12,
        finishedUnit: "IN",
        cellSizeMm: 42,
        printMarginMm: 5,
        includeMagnets: false,
        openBottom: true,
      },
      [
        {
          id: 7,
          presetCode: "prusa-mk4",
          brand: "Prusa",
          name: "Prusa MK4/MK4S",
          bedWidth: 250,
          bedDepth: 210,
          bedUnit: "MM",
        },
      ],
    );
    expect(fromColumns.selectedPrinterId).toBe("prusa-mk4");
    expect(fromColumns.input.projectName).toBe("Admin Created Drawer");
    expect(fromColumns.input.finishedUnit).toBe("in");
    expect(fromColumns.input.bedWidth).toBe(250);
  });

  it("saves new design via table insert and updates existing design via workbench_save_baseplate_design process", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? "GET", auth: headers.get("Authorization") });

      if (url.endsWith("/qqq/v1/table/workbench_container_type")) {
        return new Response(JSON.stringify({ record: { values: { id: 42 } } }), { status: 200 });
      }
      if (url.endsWith("/qqq/v1/processes/workbench_save_baseplate_design/init")) {
        return new Response(JSON.stringify({ processUUID: "proc-123" }), { status: 200 });
      }
      if (url.endsWith("/qqq/v1/processes/workbench_save_baseplate_design/proc-123/step/form")) {
        return new Response(JSON.stringify({ values: { containerTypeId: 42, markedStaleExports: 1 } }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const client = new BenchfinityApiClient("https://api.benchfinity.com", "jwt-token", fetchMock);
    const layout = deriveLayout(SAMPLE_DESIGN.input);
    const workspace: CloudWorkspace = {
      account: { id: 1, name: "Workshop", slug: "workshop", ownerUserId: "james@kof22.com" },
      systems: [{ id: 2, accountId: 1, name: "Toolbox", slug: "toolbox" }],
      containerTypes: [],
      printerProfiles: [],
    };

    const created = await client.saveDesign({
      workspace,
      existingContainerTypeId: null,
      systemId: 2,
      design: SAMPLE_DESIGN,
      layout,
    });
    expect(created).toEqual({ containerTypeId: 42, markedStaleExports: 0, created: true });

    const updated = await client.saveDesign({
      workspace,
      existingContainerTypeId: 42,
      systemId: 2,
      design: SAMPLE_DESIGN,
      layout,
    });
    expect(updated).toEqual({ containerTypeId: 42, markedStaleExports: 1, created: false });
    expect(calls.every((c) => c.auth === "Bearer jwt-token")).toBe(true);
  });
});
