import { DESIGN_SCHEMA_VERSION, applyPrinterToInput, type BaseplateDesign } from "../design";
import type { ExportFormat as LocalExportFormat } from "../export/createExportBlob";
import type { PlateInput, PlateLayout, Unit } from "../geometry/types";
import { CUSTOM_PRINTER_ID, DEFAULT_PRINTER_ID } from "../printers";
import { FACTORY_DEFAULTS } from "../settings";
import type { CloudUser } from "./oidc";

export type CloudAccount = {
  id: number;
  name: string;
  slug: string;
  ownerUserId?: string;
};

export type CloudSystem = {
  id: number;
  accountId: number;
  name: string;
  slug: string;
};

export type CloudPrinterProfile = {
  id: number;
  presetCode?: string;
  brand: string;
  name: string;
  bedWidth: number;
  bedDepth: number;
  bedUnit: string;
};

export type CloudContainerType = {
  id: number;
  accountId: number;
  systemId: number;
  printerProfileId?: number;
  name: string;
  status: string;
  finishedWidth: number;
  finishedDepth: number;
  finishedUnit: string;
  cellSizeMm: number;
  printMarginMm: number;
  includeMagnets: boolean;
  openBottom: boolean;
  gridCols?: number;
  gridRows?: number;
  tileCount?: number;
  designInputJson?: string;
  derivedLayoutJson?: string;
  modifyDate?: string;
};

export type CloudWorkspace = {
  account: CloudAccount;
  systems: CloudSystem[];
  containerTypes: CloudContainerType[];
  printerProfiles: CloudPrinterProfile[];
};

type QFilterCriteria = {
  fieldName: string;
  operator: "EQUALS";
  values: Array<string | number | boolean>;
};

type OutputRecord = {
  values?: Record<string, unknown>;
};

export class CloudApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "CloudApiError";
    this.status = status;
  }
}

export async function computeDesignInputHash(design: BaseplateDesign): Promise<string> {
  const canonical = JSON.stringify({
    schemaVersion: design.schemaVersion,
    selectedPrinterId: design.selectedPrinterId,
    input: {
      projectName: design.input.projectName,
      finishedWidth: design.input.finishedWidth,
      finishedDepth: design.input.finishedDepth,
      finishedUnit: design.input.finishedUnit,
      bedWidth: design.input.bedWidth,
      bedDepth: design.input.bedDepth,
      bedUnit: design.input.bedUnit,
      cellSizeMm: design.input.cellSizeMm,
      printMarginMm: design.input.printMarginMm,
      includeMagnets: design.input.includeMagnets,
      openBottom: design.input.openBottom,
    },
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function slugify(value: string, fallback: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug.length > 0 ? slug : fallback;
}

export function toServerUnit(unit: Unit): "MM" | "IN" {
  return unit === "in" ? "IN" : "MM";
}

export function fromServerUnit(unit: string | undefined): Unit {
  return unit?.toUpperCase() === "IN" ? "in" : "mm";
}

export function toServerExportFormat(format: LocalExportFormat, modelCount: number): "THREE_MF" | "STL" | "ZIP" {
  if (format === "3mf") {
    return "THREE_MF";
  }
  return modelCount > 1 ? "ZIP" : "STL";
}

export function parseCloudDesign(
  record: CloudContainerType,
  printerProfiles: CloudPrinterProfile[] = [],
): BaseplateDesign {
  if (record.designInputJson) {
    try {
      const parsed = JSON.parse(record.designInputJson) as Partial<BaseplateDesign>;
      if (parsed && parsed.input && typeof parsed.input === "object") {
        const fallback = FACTORY_DEFAULTS.design.input;
        const input: PlateInput = {
          projectName: typeof parsed.input.projectName === "string" ? parsed.input.projectName : record.name,
          finishedWidth: numberOr(parsed.input.finishedWidth, record.finishedWidth || fallback.finishedWidth),
          finishedDepth: numberOr(parsed.input.finishedDepth, record.finishedDepth || fallback.finishedDepth),
          finishedUnit:
            parsed.input.finishedUnit === "in" || parsed.input.finishedUnit === "mm"
              ? parsed.input.finishedUnit
              : fromServerUnit(record.finishedUnit),
          bedWidth: numberOr(parsed.input.bedWidth, fallback.bedWidth),
          bedDepth: numberOr(parsed.input.bedDepth, fallback.bedDepth),
          bedUnit:
            parsed.input.bedUnit === "in" || parsed.input.bedUnit === "mm" ? parsed.input.bedUnit : fallback.bedUnit,
          cellSizeMm: numberOr(parsed.input.cellSizeMm, record.cellSizeMm || fallback.cellSizeMm),
          printMarginMm: numberOr(parsed.input.printMarginMm, record.printMarginMm ?? fallback.printMarginMm),
          includeMagnets:
            typeof parsed.input.includeMagnets === "boolean" ? parsed.input.includeMagnets : record.includeMagnets,
          openBottom: typeof parsed.input.openBottom === "boolean" ? parsed.input.openBottom : record.openBottom,
        };
        const selectedPrinterId =
          typeof parsed.selectedPrinterId === "string" && parsed.selectedPrinterId.length > 0
            ? parsed.selectedPrinterId
            : CUSTOM_PRINTER_ID;
        return { schemaVersion: DESIGN_SCHEMA_VERSION, input, selectedPrinterId };
      }
    } catch {
      // Fall back to structured columns below.
    }
  }

  const matchedPrinter = record.printerProfileId
    ? printerProfiles.find((profile) => profile.id === record.printerProfileId)
    : undefined;
  const selectedPrinterId = matchedPrinter?.presetCode || DEFAULT_PRINTER_ID;
  const baseInput: PlateInput = {
    ...FACTORY_DEFAULTS.design.input,
    projectName: record.name,
    finishedWidth: record.finishedWidth,
    finishedDepth: record.finishedDepth,
    finishedUnit: fromServerUnit(record.finishedUnit),
    cellSizeMm: record.cellSizeMm,
    printMarginMm: record.printMarginMm,
    includeMagnets: record.includeMagnets,
    openBottom: record.openBottom,
  };
  const input =
    matchedPrinter && !matchedPrinter.presetCode
      ? {
          ...baseInput,
          bedWidth: matchedPrinter.bedWidth,
          bedDepth: matchedPrinter.bedDepth,
          bedUnit: fromServerUnit(matchedPrinter.bedUnit),
        }
      : applyPrinterToInput(baseInput, selectedPrinterId);

  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    input,
    selectedPrinterId: matchedPrinter && !matchedPrinter.presetCode ? CUSTOM_PRINTER_ID : selectedPrinterId,
  };
}

export class BenchfinityApiClient {
  private readonly apiBaseUrl: string;
  private readonly accessToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(apiBaseUrl: string, accessToken: string, fetchImpl: typeof fetch = fetch) {
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, "");
    this.accessToken = accessToken;
    this.fetchImpl = fetchImpl;
  }

  async queryTable(tableName: string, criteria: QFilterCriteria[] = []): Promise<Array<Record<string, unknown>>> {
    const body = criteria.length > 0 ? { filter: { criteria } } : {};
    const data = await this.requestJson<{ records?: OutputRecord[] }>(`/qqq/v1/table/${tableName}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return (data.records ?? []).map((entry) => entry.values ?? {});
  }

  async insertRecord(tableName: string, values: Record<string, unknown>): Promise<Record<string, unknown>> {
    const data = await this.requestJson<{ record?: OutputRecord }>(`/qqq/v1/table/${tableName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    });
    return data.record?.values ?? {};
  }

  async runProcess(processName: string, formValues: Record<string, unknown>): Promise<Record<string, unknown>> {
    const initForm = new FormData();
    initForm.set("values", "{}");
    const initResp = await this.requestJson<{ processUUID?: string; values?: Record<string, unknown> }>(
      `/qqq/v1/processes/${processName}/init`,
      { method: "POST", body: initForm },
    );
    if (!initResp.processUUID) {
      throw new CloudApiError(500, `Process ${processName} did not return a processUUID.`);
    }

    const stepForm = new FormData();
    stepForm.set("values", JSON.stringify(formValues));
    const stepResp = await this.requestJson<{
      values?: Record<string, unknown>;
      error?: string;
      userFacingError?: string;
    }>(`/qqq/v1/processes/${processName}/${initResp.processUUID}/step/form`, { method: "POST", body: stepForm });
    if (stepResp.userFacingError || stepResp.error) {
      throw new CloudApiError(400, stepResp.userFacingError ?? stepResp.error ?? `Process ${processName} failed.`);
    }
    return stepResp.values ?? {};
  }

  async loadWorkspace(user: CloudUser): Promise<CloudWorkspace> {
    const accounts = (await this.queryTable("workbench_account")).map(toAccount);
    let account = accounts.find((item) => item.ownerUserId?.toLowerCase() === user.email.toLowerCase()) ?? accounts[0];

    if (!account) {
      const label = user.name ? `${user.name}'s Workshop` : "My Workshop";
      const created = await this.insertRecord("workbench_account", {
        name: label,
        slug: slugify(user.email.split("@")[0] ?? "workshop", "workshop"),
        ownerUserId: user.email,
        defaultUnit: "MM",
        status: "ACTIVE",
      });
      account = toAccount(created);
    }

    let systems = (
      await this.queryTable("workbench_system", [{ fieldName: "accountId", operator: "EQUALS", values: [account.id] }])
    ).map(toSystem);

    if (systems.length === 0) {
      const createdSystem = await this.insertRecord("workbench_system", {
        accountId: account.id,
        name: "My Workshop",
        slug: "my-workshop",
        status: "ACTIVE",
      });
      systems = [toSystem(createdSystem)];
    }

    const [rawContainers, rawPrinters] = await Promise.all([
      this.queryTable("workbench_container_type", [
        { fieldName: "accountId", operator: "EQUALS", values: [account.id] },
      ]),
      this.queryTable("workbench_printer_profile"),
    ]);

    return {
      account,
      systems,
      containerTypes: rawContainers.map(toContainerType).sort((a, b) => a.name.localeCompare(b.name)),
      printerProfiles: rawPrinters.map(toPrinterProfile),
    };
  }

  async saveDesign(params: {
    workspace: CloudWorkspace;
    existingContainerTypeId: number | null;
    systemId: number;
    design: BaseplateDesign;
    layout: PlateLayout;
  }): Promise<{ containerTypeId: number; markedStaleExports: number; created: boolean }> {
    const { workspace, existingContainerTypeId, systemId, design, layout } = params;
    const designInputJson = JSON.stringify(design);
    const derivedLayoutJson = JSON.stringify({
      cols: layout.cols,
      rows: layout.rows,
      tileCount: layout.tiles.length,
      targetWidthMm: layout.targetWidthMm,
      targetDepthMm: layout.targetDepthMm,
      gridWidthMm: layout.gridWidthMm,
      gridDepthMm: layout.gridDepthMm,
    });
    const currentInputHash = await computeDesignInputHash(design);
    const matchedPrinter = workspace.printerProfiles.find((p) => p.presetCode === design.selectedPrinterId);

    if (existingContainerTypeId !== null) {
      const result = await this.runProcess("workbench_save_baseplate_design", {
        containerTypeId: existingContainerTypeId,
        printerProfileId: matchedPrinter?.id ?? null,
        finishedWidth: design.input.finishedWidth,
        finishedDepth: design.input.finishedDepth,
        finishedUnit: toServerUnit(design.input.finishedUnit),
        cellSizeMm: design.input.cellSizeMm,
        printMarginMm: design.input.printMarginMm,
        includeMagnets: design.input.includeMagnets,
        openBottom: design.input.openBottom,
        gridCols: layout.cols,
        gridRows: layout.rows,
        tileCount: layout.tiles.length,
        designInputJson,
        derivedLayoutJson,
        currentInputHash,
      });
      return {
        containerTypeId: existingContainerTypeId,
        markedStaleExports: numberOr(result.markedStaleExports, 0),
        created: false,
      };
    }

    const name = design.input.projectName.trim() || "Untitled Baseplate";
    const inserted = await this.insertRecord("workbench_container_type", {
      accountId: workspace.account.id,
      systemId,
      printerProfileId: matchedPrinter?.id ?? null,
      name,
      status: "ACTIVE",
      schemaVersion: design.schemaVersion,
      finishedWidth: design.input.finishedWidth,
      finishedDepth: design.input.finishedDepth,
      finishedUnit: toServerUnit(design.input.finishedUnit),
      cellSizeMm: design.input.cellSizeMm,
      printMarginMm: design.input.printMarginMm,
      includeMagnets: design.input.includeMagnets,
      openBottom: design.input.openBottom,
      gridCols: layout.cols,
      gridRows: layout.rows,
      tileCount: layout.tiles.length,
      designInputJson,
      derivedLayoutJson,
    });
    return {
      containerTypeId: numberOr(inserted.id, 0),
      markedStaleExports: 0,
      created: true,
    };
  }

  async recordExportArtifact(params: {
    accountId: number;
    containerTypeId: number;
    format: LocalExportFormat;
    modelCount: number;
    filename: string;
    sizeBytes: number;
    design: BaseplateDesign;
    layout: PlateLayout;
  }): Promise<{ exportArtifactId: number; versionNumber: number }> {
    const inputHash = await computeDesignInputHash(params.design);
    const result = await this.runProcess("workbench_record_export_artifact", {
      accountId: params.accountId,
      containerTypeId: params.containerTypeId,
      exportFormat: toServerExportFormat(params.format, params.modelCount),
      filename: params.filename,
      sizeBytes: params.sizeBytes,
      inputHash,
      summaryJson: JSON.stringify({
        cols: params.layout.cols,
        rows: params.layout.rows,
        tileCount: params.layout.tiles.length,
        modelCount: params.modelCount,
      }),
    });
    return {
      exportArtifactId: numberOr(result.exportArtifactId, 0),
      versionNumber: numberOr(result.versionNumber, 1),
    };
  }

  private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    headers.set("Accept", "application/json");
    const response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
      ...init,
      headers,
    });
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const text = await response.text();
        if (text) {
          const parsed = JSON.parse(text) as { userFacingError?: string; message?: string; error?: string };
          detail = parsed.userFacingError ?? parsed.message ?? parsed.error ?? detail;
        }
      } catch {
        // Keep HTTP status fallback.
      }
      throw new CloudApiError(response.status, detail);
    }
    return (await response.json()) as T;
  }
}

function numberOr(value: unknown, fallback: number): number {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(num) ? num : fallback;
}

function stringOr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function toAccount(raw: Record<string, unknown>): CloudAccount {
  return {
    id: numberOr(raw.id, 0),
    name: stringOr(raw.name, "Workshop"),
    slug: stringOr(raw.slug, "workshop"),
    ownerUserId: typeof raw.ownerUserId === "string" ? raw.ownerUserId : undefined,
  };
}

function toSystem(raw: Record<string, unknown>): CloudSystem {
  return {
    id: numberOr(raw.id, 0),
    accountId: numberOr(raw.accountId, 0),
    name: stringOr(raw.name, "System"),
    slug: stringOr(raw.slug, "system"),
  };
}

function toPrinterProfile(raw: Record<string, unknown>): CloudPrinterProfile {
  return {
    id: numberOr(raw.id, 0),
    presetCode: typeof raw.presetCode === "string" ? raw.presetCode : undefined,
    brand: stringOr(raw.brand, "Custom"),
    name: stringOr(raw.name, "Printer"),
    bedWidth: numberOr(raw.bedWidth, 256),
    bedDepth: numberOr(raw.bedDepth, 256),
    bedUnit: stringOr(raw.bedUnit, "MM"),
  };
}

function toContainerType(raw: Record<string, unknown>): CloudContainerType {
  return {
    id: numberOr(raw.id, 0),
    accountId: numberOr(raw.accountId, 0),
    systemId: numberOr(raw.systemId, 0),
    printerProfileId: raw.printerProfileId != null ? numberOr(raw.printerProfileId, 0) : undefined,
    name: stringOr(raw.name, "Untitled"),
    status: stringOr(raw.status, "ACTIVE"),
    finishedWidth: numberOr(raw.finishedWidth, 250),
    finishedDepth: numberOr(raw.finishedDepth, 210),
    finishedUnit: stringOr(raw.finishedUnit, "MM"),
    cellSizeMm: numberOr(raw.cellSizeMm, 42),
    printMarginMm: numberOr(raw.printMarginMm, 5),
    includeMagnets: Boolean(raw.includeMagnets),
    openBottom: raw.openBottom === undefined ? true : Boolean(raw.openBottom),
    gridCols: raw.gridCols != null ? numberOr(raw.gridCols, 0) : undefined,
    gridRows: raw.gridRows != null ? numberOr(raw.gridRows, 0) : undefined,
    tileCount: raw.tileCount != null ? numberOr(raw.tileCount, 0) : undefined,
    designInputJson: typeof raw.designInputJson === "string" ? raw.designInputJson : undefined,
    derivedLayoutJson: typeof raw.derivedLayoutJson === "string" ? raw.derivedLayoutJson : undefined,
    modifyDate: typeof raw.modifyDate === "string" ? raw.modifyDate : undefined,
  };
}
