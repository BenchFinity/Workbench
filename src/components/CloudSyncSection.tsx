import { Cloud, CloudUpload, LogIn, LogOut, Plus, RefreshCw } from "lucide-react";
import type { CloudWorkspace } from "../cloud/api";
import type { CloudUser } from "../cloud/oidc";

export type CloudSyncProps = {
  user: CloudUser | null;
  workspace: CloudWorkspace | null;
  selectedContainerTypeId: number | null;
  busy: boolean;
  canSave: boolean;
  message: string | null;
  error: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onRefresh: () => void;
  onSelectContainerType: (id: number | null) => void;
  onSave: () => void;
  onSaveAsNew: () => void;
};

export function CloudHeaderAction({
  user,
  busy,
  onSignIn,
  onSignOut,
}: Pick<CloudSyncProps, "user" | "busy" | "onSignIn" | "onSignOut">) {
  if (!user) {
    return (
      <button
        className="secondary-button cloud-auth-button"
        type="button"
        onClick={onSignIn}
        disabled={busy}
        title="Sign in with Benchfinity to save and sync designs"
      >
        <LogIn size={15} />
        <span>Sign in</span>
      </button>
    );
  }

  return (
    <button
      className="icon-button"
      type="button"
      onClick={onSignOut}
      disabled={busy}
      aria-label={`Sign out (${user.email})`}
      title={`Signed in as ${user.email} — click to sign out`}
    >
      <LogOut size={16} />
    </button>
  );
}

export function CloudSyncSection({
  user,
  workspace,
  selectedContainerTypeId,
  busy,
  canSave,
  message,
  error,
  onRefresh,
  onSelectContainerType,
  onSave,
  onSaveAsNew,
}: Omit<CloudSyncProps, "onSignIn" | "onSignOut">) {
  if (!user) {
    return null;
  }

  const systemsById = new Map((workspace?.systems ?? []).map((sys) => [sys.id, sys.name]));
  const containerTypes = workspace?.containerTypes ?? [];

  return (
    <fieldset className="cloud-sync-panel">
      <div className="cloud-sync-head">
        <span className="cloud-sync-title">
          <Cloud size={15} />
          <span>Cloud Sync</span>
        </span>
        <span className="cloud-user-chip" title={user.email}>
          {user.name}
        </span>
        <button
          className="icon-button cloud-mini-button"
          type="button"
          onClick={onRefresh}
          disabled={busy}
          aria-label="Refresh saved designs"
          title="Refresh saved designs from Benchfinity Server"
        >
          <RefreshCw size={14} />
        </button>
      </div>

      <label className="field">
        <span>Saved design</span>
        <select
          value={selectedContainerTypeId === null ? "" : String(selectedContainerTypeId)}
          disabled={busy || !workspace}
          onChange={(event) => {
            const raw = event.target.value;
            onSelectContainerType(raw === "" ? null : Number(raw));
          }}
        >
          <option value="">+ New unsaved design</option>
          {containerTypes.map((item) => {
            const systemName = systemsById.get(item.systemId);
            const label = systemName ? `${systemName} / ${item.name}` : item.name;
            return (
              <option key={item.id} value={String(item.id)}>
                {label}
              </option>
            );
          })}
        </select>
      </label>

      <div className="two-col">
        <button
          className="secondary-button cloud-action-button"
          type="button"
          onClick={onSave}
          disabled={busy || !canSave || !workspace}
        >
          <CloudUpload size={15} />
          <span>{selectedContainerTypeId === null ? "Save to Cloud" : "Update Cloud"}</span>
        </button>
        <button
          className="secondary-button cloud-action-button"
          type="button"
          onClick={onSaveAsNew}
          disabled={busy || !canSave || !workspace}
        >
          <Plus size={15} />
          <span>Save As New</span>
        </button>
      </div>

      {error && <p className="cloud-error">{error}</p>}
      {message && !error && <p className="status-text">{message}</p>}
    </fieldset>
  );
}
