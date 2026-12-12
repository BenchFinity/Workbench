import { useCallback, useEffect, useMemo, useState } from "react";
import { BenchfinityApiClient, CloudApiError, parseCloudDesign, type CloudWorkspace } from "./cloud/api";
import { resolveCloudConfig } from "./cloud/config";
import {
  SessionExpiredError,
  buildSignInUrl,
  buildSignOutUrl,
  completeSignInCallback,
  ensureFreshSession,
  loadStoredSession,
  saveStoredSession,
  type CloudSession,
} from "./cloud/oidc";
import { PlateControls } from "./components/PlateControls";
import { SettingsDialog } from "./components/SettingsDialog";
import { WorkspacePanel } from "./components/WorkspacePanel";
import { createConnectorKeyObjects } from "./export/connectorKeyObjects";
import { createExportBlob, exportFileExtension, exportStatusLabel, type ExportFormat } from "./export/createExportBlob";
import { triggerDownload, type DownloadInfo } from "./export/download";
import { buildExportFilename } from "./export/filenames";
import { createConnectorKeyPart, createPlateModels } from "./geometry/model";
import { deriveLayout } from "./geometry/layout";
import type { PlateInput } from "./geometry/types";
import { CUSTOM_PRINTER_ID, groupPrintersByBrand } from "./printers";
import { DESIGN_SCHEMA_VERSION, applyPrinterToInput } from "./design";
import { FACTORY_DEFAULTS, loadSavedDefaults, saveDefaults, type AppDefaults } from "./settings";
import { validateExport } from "./validation";

const pendingCallbackExchanges = new Map<string, Promise<CloudSession>>();

function hasOidcCallbackParams(): boolean {
  return (
    window.location.pathname === "/auth/callback" &&
    (window.location.search.includes("code=") || window.location.search.includes("error="))
  );
}

export function App() {
  const initialDefaults = useMemo(() => loadSavedDefaults(), []);
  const initialCloudSession = useMemo(() => loadStoredSession(), []);
  const cloudConfig = useMemo(() => resolveCloudConfig(window.location.origin), []);
  const [savedDefaults, setSavedDefaults] = useState<AppDefaults>(initialDefaults);
  const [draftDefaults, setDraftDefaults] = useState<AppDefaults>(initialDefaults);
  const [input, setInput] = useState<PlateInput>(initialDefaults.design.input);
  const [selectedPrinterId, setSelectedPrinterId] = useState(initialDefaults.design.selectedPrinterId);
  const [exploded, setExploded] = useState(initialDefaults.exploded);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [downloadInfo, setDownloadInfo] = useState<DownloadInfo | null>(null);

  const [cloudSession, setCloudSession] = useState<CloudSession | null>(initialCloudSession);
  const [cloudWorkspace, setCloudWorkspace] = useState<CloudWorkspace | null>(null);
  const [selectedContainerTypeId, setSelectedContainerTypeId] = useState<number | null>(null);
  const [cloudBusy, setCloudBusy] = useState(() => hasOidcCallbackParams() || initialCloudSession !== null);
  const [cloudMessage, setCloudMessage] = useState<string | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);

  const layout = useMemo(() => deriveLayout(input), [input]);
  const models = useMemo(() => (layout.errors.length > 0 ? [] : createPlateModels(layout, input)), [input, layout]);
  const validation = useMemo(() => validateExport(input, layout), [input, layout]);
  const connectorKey = useMemo(() => createConnectorKeyPart(), []);
  const printerGroups = useMemo(() => groupPrintersByBrand(), []);
  const canExport = validation.isValid && models.length > 0 && !exporting;
  const isCustomPrinter = selectedPrinterId === CUSTOM_PRINTER_ID;

  useEffect(() => {
    return () => {
      if (downloadInfo) {
        URL.revokeObjectURL(downloadInfo.url);
      }
    };
  }, [downloadInfo]);

  const clearCloudAuth = useCallback((message?: string) => {
    saveStoredSession(null);
    setCloudSession(null);
    setCloudWorkspace(null);
    setSelectedContainerTypeId(null);
    setCloudMessage(null);
    setCloudError(null);
    if (message) {
      setStatus(message);
    }
  }, []);

  const loadWorkspaceAsync = useCallback(
    async (session: CloudSession): Promise<{ fresh: CloudSession; workspace: CloudWorkspace }> => {
      const fresh = await ensureFreshSession(cloudConfig, session);
      const client = new BenchfinityApiClient(cloudConfig.apiBaseUrl, fresh.accessToken);
      const workspace = await client.loadWorkspace(fresh.user);
      return { fresh, workspace };
    },
    [cloudConfig],
  );

  const fetchWorkspaceForSession = useCallback(
    async (session: CloudSession): Promise<CloudWorkspace | null> => {
      setCloudBusy(true);
      setCloudError(null);
      try {
        const { fresh, workspace } = await loadWorkspaceAsync(session);
        if (fresh !== session) {
          setCloudSession(fresh);
        }
        setCloudWorkspace(workspace);
        setSelectedContainerTypeId((current) =>
          current !== null && workspace.containerTypes.some((item) => item.id === current) ? current : null,
        );
        return workspace;
      } catch (error) {
        if (error instanceof SessionExpiredError || (error instanceof CloudApiError && error.status === 401)) {
          clearCloudAuth("Your Benchfinity session expired. Please sign in again.");
          return null;
        }
        setCloudError(error instanceof Error ? error.message : "Unable to load Benchfinity cloud workspace.");
        return null;
      } finally {
        setCloudBusy(false);
      }
    },
    [clearCloudAuth, loadWorkspaceAsync],
  );

  useEffect(() => {
    let cancelled = false;

    const bootstrapCloud = async () => {
      let activeSession = initialCloudSession;

      if (window.location.pathname === "/auth/callback") {
        const search = window.location.search;
        if (!search || (!search.includes("code=") && !search.includes("error="))) {
          window.history.replaceState(null, "", "/");
          if (!cancelled) {
            setCloudBusy(false);
          }
          return;
        }

        let exchange = pendingCallbackExchanges.get(search);
        if (!exchange) {
          exchange = completeSignInCallback(cloudConfig, search);
          pendingCallbackExchanges.set(search, exchange);
        }

        try {
          activeSession = await exchange;
          window.history.replaceState(null, "", "/");
          if (cancelled) {
            return;
          }
          setCloudSession(activeSession);
          setCloudMessage(`Signed in as ${activeSession.user.email}.`);
        } catch (error: unknown) {
          window.history.replaceState(null, "", "/");
          if (!cancelled) {
            const message = error instanceof Error ? error.message : "Sign-in failed.";
            setStatus(`Sign-in failed: ${message}`);
            setCloudBusy(false);
          }
          return;
        } finally {
          pendingCallbackExchanges.delete(search);
        }
      }

      if (!activeSession) {
        return;
      }

      try {
        const { fresh, workspace } = await loadWorkspaceAsync(activeSession);
        if (cancelled) {
          return;
        }
        if (fresh !== activeSession) {
          setCloudSession(fresh);
        }
        setCloudWorkspace(workspace);
        setSelectedContainerTypeId((current) =>
          current !== null && workspace.containerTypes.some((item) => item.id === current) ? current : null,
        );
      } catch (error) {
        if (cancelled) {
          return;
        }
        if (error instanceof SessionExpiredError || (error instanceof CloudApiError && error.status === 401)) {
          clearCloudAuth("Your Benchfinity session expired. Please sign in again.");
          return;
        }
        setCloudError(error instanceof Error ? error.message : "Unable to load Benchfinity cloud workspace.");
      } finally {
        if (!cancelled) {
          setCloudBusy(false);
        }
      }
    };

    void bootstrapCloud();

    return () => {
      cancelled = true;
    };
  }, [clearCloudAuth, cloudConfig, initialCloudSession, loadWorkspaceAsync]);

  const handleSignIn = async () => {
    setCloudBusy(true);
    setCloudError(null);
    try {
      const signInUrl = await buildSignInUrl(cloudConfig);
      window.location.assign(signInUrl);
    } catch (error) {
      setCloudBusy(false);
      const message = error instanceof Error ? error.message : "Unable to start sign-in.";
      setStatus(`Sign-in unavailable: ${message}`);
    }
  };

  const handleSignOut = async () => {
    const activeSession = cloudSession;
    clearCloudAuth("Signed out.");
    const signOutUrl = await buildSignOutUrl(cloudConfig, activeSession);
    if (signOutUrl) {
      window.location.assign(signOutUrl);
    }
  };

  const handleRefreshCloud = async () => {
    if (!cloudSession) {
      return;
    }
    const workspace = await fetchWorkspaceForSession(cloudSession);
    if (workspace) {
      setCloudMessage(`Synced ${workspace.containerTypes.length} saved design(s).`);
    }
  };

  const handleSelectContainerType = (id: number | null) => {
    setSelectedContainerTypeId(id);
    setCloudError(null);
    if (id === null || !cloudWorkspace) {
      setCloudMessage(null);
      return;
    }
    const record = cloudWorkspace.containerTypes.find((item) => item.id === id);
    if (!record) {
      return;
    }
    const parsed = parseCloudDesign(record, cloudWorkspace.printerProfiles);
    setSelectedPrinterId(parsed.selectedPrinterId);
    setInput(parsed.input);
    setDownloadInfo(null);
    setStatus(null);
    setCloudMessage(`Loaded "${record.name}" from Benchfinity Server.`);
  };

  const handleSaveCloud = async (asNew: boolean) => {
    if (!cloudSession || !cloudWorkspace || !validation.isValid) {
      return;
    }
    const defaultSystem = cloudWorkspace.systems[0];
    if (!defaultSystem) {
      setCloudError("No workshop system available in your Benchfinity account.");
      return;
    }

    setCloudBusy(true);
    setCloudError(null);
    try {
      const fresh = await ensureFreshSession(cloudConfig, cloudSession);
      if (fresh !== cloudSession) {
        setCloudSession(fresh);
      }
      const client = new BenchfinityApiClient(cloudConfig.apiBaseUrl, fresh.accessToken);
      const existingRecord =
        !asNew && selectedContainerTypeId !== null
          ? cloudWorkspace.containerTypes.find((item) => item.id === selectedContainerTypeId)
          : undefined;

      const result = await client.saveDesign({
        workspace: cloudWorkspace,
        existingContainerTypeId: asNew ? null : selectedContainerTypeId,
        systemId: existingRecord?.systemId ?? defaultSystem.id,
        design: {
          schemaVersion: DESIGN_SCHEMA_VERSION,
          input,
          selectedPrinterId,
        },
        layout,
      });

      const refreshed = await client.loadWorkspace(fresh.user);
      setCloudWorkspace(refreshed);
      setSelectedContainerTypeId(result.containerTypeId > 0 ? result.containerTypeId : null);

      if (result.created) {
        setCloudMessage(`Saved new cloud design (#${result.containerTypeId}).`);
      } else if (result.markedStaleExports > 0) {
        setCloudMessage(
          `Updated cloud design (#${result.containerTypeId}); ${result.markedStaleExports} export(s) marked stale.`,
        );
      } else {
        setCloudMessage(`Updated cloud design (#${result.containerTypeId}).`);
      }
    } catch (error) {
      if (error instanceof SessionExpiredError || (error instanceof CloudApiError && error.status === 401)) {
        clearCloudAuth("Your Benchfinity session expired. Please sign in again.");
        return;
      }
      setCloudError(error instanceof Error ? error.message : "Failed to save design to Benchfinity Server.");
    } finally {
      setCloudBusy(false);
    }
  };

  const updateInput = (patch: Partial<PlateInput>) => {
    setInput((current) => ({ ...current, ...patch }));
    setStatus(null);
    setDownloadInfo(null);
  };

  const updatePrinter = (printerId: string) => {
    setSelectedPrinterId(printerId);
    setStatus(null);
    setDownloadInfo(null);
    setInput((current) => applyPrinterToInput(current, printerId));
  };

  const reset = () => {
    applyDefaults(savedDefaults);
    setStatus(null);
    setDownloadInfo(null);
  };

  const openSettings = () => {
    setDraftDefaults(savedDefaults);
    setSettingsOpen(true);
  };

  const closeSettings = () => {
    setSettingsOpen(false);
  };

  const applyDefaults = (defaults: AppDefaults) => {
    setSelectedPrinterId(defaults.design.selectedPrinterId);
    setInput(defaults.design.input);
    setExploded(defaults.exploded);
  };

  const saveDefaultSettings = () => {
    const saved = saveDefaults(draftDefaults);
    setSavedDefaults(saved);
    applyDefaults(saved);
    setSettingsOpen(false);
    setStatus("Defaults saved.");
    setDownloadInfo(null);
  };

  const useCurrentAsDefaults = () => {
    setDraftDefaults({
      design: {
        schemaVersion: DESIGN_SCHEMA_VERSION,
        input,
        selectedPrinterId,
      },
      exploded,
    });
  };

  const restoreFactoryDefaults = () => {
    setDraftDefaults(FACTORY_DEFAULTS);
  };

  const exportFiles = async (format: ExportFormat) => {
    if (!canExport) {
      setStatus("Resolve validation errors before export.");
      return;
    }

    setExporting(true);
    setStatus(null);

    try {
      const exportFilename = buildExportFilename(
        input.projectName,
        layout.cols,
        layout.rows,
        exportFileExtension(format, models),
      );
      const blob = await createExportBlob({
        format,
        input,
        layout,
        models,
        connectorKey,
        additionalObjects: createConnectorKeyObjects(input, layout, connectorKey),
      });

      const url = URL.createObjectURL(blob);
      setDownloadInfo({
        filename: exportFilename,
        url,
        size: blob.size,
      });
      triggerDownload(url, exportFilename);
      setStatus(`${exportStatusLabel(format, models)} ready.`);

      if (cloudSession && cloudWorkspace && selectedContainerTypeId !== null) {
        void (async () => {
          try {
            const fresh = await ensureFreshSession(cloudConfig, cloudSession);
            if (fresh !== cloudSession) {
              setCloudSession(fresh);
            }
            const client = new BenchfinityApiClient(cloudConfig.apiBaseUrl, fresh.accessToken);
            const recorded = await client.recordExportArtifact({
              accountId: cloudWorkspace.account.id,
              containerTypeId: selectedContainerTypeId,
              format,
              modelCount: models.length,
              filename: exportFilename,
              sizeBytes: blob.size,
              design: {
                schemaVersion: DESIGN_SCHEMA_VERSION,
                input,
                selectedPrinterId,
              },
              layout,
            });
            setCloudMessage(`Recorded export v${recorded.versionNumber} to Benchfinity Server.`);
          } catch (recordError) {
            if (
              recordError instanceof SessionExpiredError ||
              (recordError instanceof CloudApiError && recordError.status === 401)
            ) {
              clearCloudAuth("Export downloaded. Your Benchfinity session expired; sign in again to sync.");
              return;
            }
            setCloudError(
              recordError instanceof Error
                ? `Export downloaded, but cloud sync failed: ${recordError.message}`
                : "Export downloaded, but cloud sync failed.",
            );
          }
        })();
      }
    } catch (error) {
      setDownloadInfo(null);
      setStatus(`Export failed: ${error instanceof Error ? error.message : "Unknown error."}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="page-shell">
      <main className="app-shell">
        <PlateControls
          input={input}
          layout={layout}
          printerGroups={printerGroups}
          selectedPrinterId={selectedPrinterId}
          isCustomPrinter={isCustomPrinter}
          exploded={exploded}
          canExport={canExport}
          validationErrors={validation.errors}
          warnings={layout.warnings}
          modelCount={models.length}
          downloadInfo={downloadInfo}
          status={status}
          cloudSync={{
            user: cloudSession?.user ?? null,
            workspace: cloudWorkspace,
            selectedContainerTypeId,
            busy: cloudBusy,
            canSave: validation.isValid,
            message: cloudMessage,
            error: cloudError,
            onSignIn: () => {
              void handleSignIn();
            },
            onSignOut: () => {
              void handleSignOut();
            },
            onRefresh: () => {
              void handleRefreshCloud();
            },
            onSelectContainerType: handleSelectContainerType,
            onSave: () => {
              void handleSaveCloud(false);
            },
            onSaveAsNew: () => {
              void handleSaveCloud(true);
            },
          }}
          onInputChange={updateInput}
          onPrinterChange={updatePrinter}
          onExplodedChange={setExploded}
          onOpenSettings={openSettings}
          onReset={reset}
          onExport={exportFiles}
        />

        <WorkspacePanel input={input} layout={layout} models={models} exploded={exploded} />
      </main>
      <footer className="app-footer">
        <span>Benchfinity</span>
        <span>
          <a href="https://www.benchfinity.com" target="_blank" rel="noreferrer">
            benchfinity.com
          </a>
        </span>
      </footer>
      <SettingsDialog
        open={settingsOpen}
        draft={draftDefaults}
        printerGroups={printerGroups}
        onClose={closeSettings}
        onDraftChange={setDraftDefaults}
        onFactoryDefaults={restoreFactoryDefaults}
        onSave={saveDefaultSettings}
        onUseCurrent={useCurrentAsDefaults}
      />
    </div>
  );
}
