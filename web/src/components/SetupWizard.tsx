import { SecretInput } from "@/components/ui/secret-input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select } from "@/components/ui/select";
import { t as tr, useLocale } from "../i18n";
import { useEffect, useState, type FormEvent } from "react";
import {
  CheckCircleIcon,
  CircleNotchIcon,
  KeyIcon,
  LightningIcon,
  PlugsConnectedIcon,
  RobotIcon,
  BooksIcon,
  RocketLaunchIcon,
  CpuIcon,
} from "@phosphor-icons/react";
import { probeError } from "../lib/providers";
import { api, setToken, type SetupStatus } from "../api";
import { invalidateSettings } from "../lib/modelref";
import { PROVIDER_PRESETS } from "../lib/presets";
import { Button } from "./ui/button";

const STEPS = [
  "account",
  "provider",
  "channel",
  "agents",
  "skills",
  "done",
] as const;
type Step = (typeof STEPS)[number];

export function SetupWizard({
  status,
  onDone,
}: {
  status: SetupStatus;
  onDone: () => void;
}) {
  useLocale();
  const [step, setStep] = useState<Step>(
    status.hasOwner ? "provider" : "account",
  );
  const [error, setError] = useState("");
  const [skipped, setSkipped] = useState<string[]>(status.skipped);
  const [agentChoice, setAgentChoice] = useState<string[]>([]);

  const stepIndex = STEPS.indexOf(step);
  const next = () => setStep(STEPS[Math.min(stepIndex + 1, STEPS.length - 1)]!);
  const back = () => setStep(STEPS[Math.max(stepIndex - 1, 0)]!);
  const skip = async (name: Step) => {
    try {
      const result = await api.setupSkip(name);
      setSkipped(result.skipped);
    } catch {
      /* skipping is best-effort */
    }
    next();
  };

  return (
    <div className="setup-screen">
      <div className="setup-card">
        <aside className="setup-steps">
          <div className="setup-brand">
            <RocketLaunchIcon size={22} />
            <strong>OpenSuperAgent</strong>
            <small>{tr("setup.subtitle")}</small>
          </div>
          {STEPS.slice(0, -1).map((id, i) => (
            <div
              key={id}
              className={`setup-step ${id === step ? "current" : ""} ${
                stepIndex > i || (id === "account" && status.hasOwner)
                  ? "past"
                  : ""
              }`}
            >
              <span className="setup-step-dot">
                {stepIndex > i || (id === "account" && status.hasOwner)
                  ? skipped.includes(id)
                    ? "–"
                    : "✓"
                  : i + 1}
              </span>
              <span>{tr(`setup.step.${id}`)}</span>
              {skipped.includes(id) && stepIndex > i && (
                <small>{tr("setup.skippedTag")}</small>
              )}
            </div>
          ))}
        </aside>
        <main className="setup-body">
          {error && <div className="error-banner">{error}</div>}
          {step === "account" && (
            <AccountStep
              onError={setError}
              onDone={() => {
                setError("");
                next();
              }}
            />
          )}
          {step === "provider" && (
            <ProviderStep
              onDone={() => next()}
              onSkip={() => skip("provider")}
              onBack={back}
            />
          )}
          {step === "channel" && (
            <ChannelStep
              onDone={() => next()}
              onSkip={() => skip("channel")}
              onBack={back}
            />
          )}
          {step === "agents" && (
            <CatalogStep
              kind="agents"
              onDone={(selected) => {
                setAgentChoice(selected);
                next();
              }}
              onSkip={() => skip("agents")}
              onBack={back}
            />
          )}
          {step === "skills" && (
            <CatalogStep
              kind="skills"
              agentChoice={agentChoice}
              onDone={() => next()}
              onSkip={() => skip("skills")}
              onBack={back}
            />
          )}
          {step === "done" && <DoneStep skipped={skipped} onEnter={onDone} />}
        </main>
      </div>
    </div>
  );
}

function StepNav({
  onSkip,
  onBack,
  skipLabel,
  children,
}: {
  onSkip?: () => void;
  onBack?: () => void;
  skipLabel?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="form-action-row provider-save-row">
      {onBack && (
        <Button type="button" variant="outline" onClick={onBack}>
          {tr("setup.back")}
        </Button>
      )}
      {onSkip && (
        <Button type="button" variant="ghost" onClick={onSkip}>
          {skipLabel ?? tr("setup.skip")}
        </Button>
      )}
      {children}
    </div>
  );
}

function AccountStep({
  onDone,
  onError,
}: {
  onDone: () => void;
  onError: (e: string) => void;
}) {
  useLocale();
  const [draft, setDraft] = useState({
    username: "",
    password: "",
    confirm: "",
  });
  const [busy, setBusy] = useState(false);
  const mismatch = draft.confirm.length > 0 && draft.password !== draft.confirm;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (draft.password !== draft.confirm) return;
    setBusy(true);
    try {
      const session = await api.setupAccount({
        username: draft.username.trim(),
        password: draft.password,
      });
      setToken(session.token);
      onDone();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="settings-form" onSubmit={submit}>
      <h2>
        <KeyIcon size={20} />
        {tr("setup.account.title")}
      </h2>
      <p className="muted">{tr("setup.account.body")}</p>
      <label>
        {tr("setup.account.username")}
        <input
          required
          maxLength={60}
          autoComplete="username"
          value={draft.username}
          onChange={(e) => setDraft({ ...draft, username: e.target.value })}
        />
      </label>
      <label>
        {tr("setup.account.password")}
        <small>{tr("setup.account.passwordHint")}</small>
        <SecretInput
          required
          type="password"
          minLength={8}
          autoComplete="new-password"
          value={draft.password}
          onChange={(e) => setDraft({ ...draft, password: e.target.value })}
        />
      </label>
      <label>
        {tr("setup.account.confirm")}
        <SecretInput
          required
          type="password"
          autoComplete="new-password"
          value={draft.confirm}
          onChange={(e) => setDraft({ ...draft, confirm: e.target.value })}
        />
        {mismatch && (
          <small className="field-error">{tr("setup.account.mismatch")}</small>
        )}
      </label>
      <StepNav>
        <Button
          type="submit"
          disabled={busy || mismatch || draft.password.length < 8}
        >
          {busy ? tr("common.saving") : tr("setup.account.create")}
        </Button>
      </StepNav>
    </form>
  );
}

function ProviderStep({
  onDone,
  onSkip,
  onBack,
}: {
  onDone: () => void;
  onSkip: () => void;
  onBack: () => void;
}) {
  useLocale();
  const [preset, setPreset] = useState(() =>
    PROVIDER_PRESETS.findIndex((p) => p.key === "deepseek"),
  );
  const [draft, setDraft] = useState(() => {
    const initial = PROVIDER_PRESETS.find((p) => p.key === "deepseek")!;
    return { name: initial.name, baseUrl: initial.baseUrl, apiKey: "" };
  });
  const [models, setModels] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [routerModel, setRouterModel] = useState("");
  const [agentModel, setAgentModel] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);

  const [manual, setManual] = useState("");
  const attached = [
    ...new Set([
      ...selected,
      ...manual
        .split(/[,，]/)
        .map((id) => id.trim())
        .filter(Boolean),
    ]),
  ];
  function resetModels() {
    setNotice(null);
    setModels([]);
    setSelected([]);
    setRouterModel("");
    setAgentModel("");
    setManual("");
  }
  const choosePreset = (index: number) => {
    if (index === preset) return;
    resetModels();
    setPreset(index);
    const p = PROVIDER_PRESETS[index]!;
    setDraft({
      name: p.baseUrl ? tr(p.name) : "",
      baseUrl: p.baseUrl,
      apiKey: "",
    });
  };

  const probe = async () => {
    setBusy("probe");
    setNotice(null);
    try {
      const result = await api.probeProvider({
        protocol: PROVIDER_PRESETS[preset]!.protocol,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        action: "models",
      });
      setModels(result.models);
      setSelected(result.models.slice(0, 1));
      setRouterModel(result.models[0] ?? "");
      setAgentModel(result.models[0] ?? "");
      setNotice({
        text: result.models.length
          ? tr("model.modelsFound", { v0: result.models.length })
          : tr("model.notFound"),
        error: !result.models.length,
      });
    } catch (e) {
      setNotice({
        text: probeError(e),
        error: true,
      });
    } finally {
      setBusy("");
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("save");
    setNotice(null);
    try {
      const id =
        draft.name
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 60) || "provider-" + Date.now().toString(36);
      if (
        !attached.length ||
        attached.length > 200 ||
        attached.some((m) => m.length > 200)
      ) {
        setNotice({ text: tr("model.limit"), error: true });
        return;
      }
      const router = attached.includes(routerModel) ? routerModel : attached[0];
      const agent = attached.includes(agentModel) ? agentModel : router;
      await api.saveProvider({
        id,
        name: draft.name,
        protocol: PROVIDER_PRESETS[preset]!.protocol,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey.trim(),
        models: attached,
        maxTokens: 8192,
        createOnly: true,
        initialModels: router && agent ? { router, agent } : undefined,
      });
      invalidateSettings();
      onDone();
    } catch (err) {
      setNotice({
        text: probeError(err),
        error: true,
      });
    } finally {
      setBusy("");
    }
  };

  return (
    <form className="settings-form" onSubmit={save}>
      <fieldset className="settings-form" disabled={!!busy}>
        <h2>
          <CpuIcon size={20} />
          {tr("setup.provider.title")}
        </h2>
        <p className="muted">{tr("setup.provider.body")}</p>
        <label>
          {tr("model.quickSetup")}
          <Select
            value={preset}
            onValueChange={(next) => choosePreset(Number(next))}
            options={PROVIDER_PRESETS.map((p, i) => ({
              value: i,
              label: tr(p.name),
            }))}
          />
        </label>
        <div className="form-columns">
          <label>
            {tr("model.name")}
            <input
              required
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <label>
            Base URL
            <input
              required
              type="url"
              value={draft.baseUrl}
              onChange={(e) => {
                resetModels();
                setDraft({ ...draft, baseUrl: e.target.value });
              }}
            />
          </label>
        </div>
        <label>
          API Key
          <SecretInput
            type="password"
            autoComplete="off"
            value={draft.apiKey}
            onChange={(e) => {
              resetModels();
              setDraft({ ...draft, apiKey: e.target.value });
            }}
            placeholder={tr("model.apiKeyPlaceholder")}
          />
        </label>
        <div className="form-action-row">
          <Button
            type="button"
            variant="outline"
            disabled={!!busy || !draft.baseUrl.trim()}
            onClick={() => void probe()}
          >
            <LightningIcon className={busy === "probe" ? "spin" : ""} />
            {tr("setup.provider.probe")}
          </Button>
        </div>
        <label>
          {tr("model.modelId")}
          <input
            value={manual}
            disabled={!!busy}
            placeholder={tr("model.manual")}
            onChange={(e) => setManual(e.target.value)}
          />
        </label>
        {models.length > 0 && (
          <fieldset className="agent-checks">
            <legend>{tr("setup.provider.models")}</legend>
            <div className="check-list">
              {models.map((model) => (
                <label key={model} className="check-row">
                  <Checkbox
                    disabled={
                      !!busy ||
                      (!selected.includes(model) && selected.length >= 200)
                    }
                    checked={selected.includes(model)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, model]
                          : selected.filter((m) => m !== model),
                      )
                    }
                  />
                  <span className="check-name">{model}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {attached.length > 0 && (
          <>
            <label>
              {tr("setup.provider.routerModel")}
              <small>{tr("setup.provider.routerModelHint")}</small>
              <Select
                value={
                  attached.includes(routerModel)
                    ? routerModel
                    : (attached[0] ?? "")
                }
                onValueChange={(next) => setRouterModel(next)}
                options={attached}
              />
            </label>
            <label>
              {tr("setup.provider.agentModel")}
              <small>{tr("setup.provider.agentModelHint")}</small>
              <Select
                value={
                  attached.includes(agentModel)
                    ? agentModel
                    : (attached[0] ?? "")
                }
                onValueChange={(next) => setAgentModel(next)}
                options={attached}
              />
            </label>
          </>
        )}
        {notice && (
          <div className={notice.error ? "error-banner" : "save-notice"}>
            {!notice.error && <CheckCircleIcon size={15} />}
            {notice.text}
          </div>
        )}
      </fieldset>
      <StepNav onSkip={onSkip} onBack={onBack}>
        <Button type="submit" disabled={!!busy || !attached.length}>
          {busy === "save" ? tr("common.saving") : tr("setup.provider.save")}
        </Button>
      </StepNav>
    </form>
  );
}

function ChannelStep({
  onDone,
  onSkip,
  onBack,
}: {
  onDone: () => void;
  onSkip: () => void;
  onBack: () => void;
}) {
  useLocale();
  const [choice, setChoice] = useState<
    "none" | "github" | "feishu" | "webhook"
  >("none");
  const [github, setGithub] = useState({ token: "", repo: "", actor: "" });
  const [feishu, setFeishu] = useState({
    appId: "",
    appSecret: "",
    chatId: "",
    botOpenId: "",
  });
  const [hook, setHook] = useState({
    secret: "",
    callbackUrl: "",
    outboundSecret: "",
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      if (choice === "github") {
        await api.saveAdapter("github", {
          enabled: true,
          receiveMode: "polling",
          token: github.token,
          repos: github.repo ? [github.repo] : [],
          actors: [github.actor.trim()],
        });
      } else if (choice === "feishu") {
        await api.saveAdapter("feishu", {
          enabled: true,
          appId: feishu.appId,
          appSecret: feishu.appSecret,
          receiveMode: "websocket",
          chats: [feishu.chatId.trim()],
          botOpenId: feishu.botOpenId.trim(),
        });
      } else if (choice === "webhook") {
        await api.saveAdapter("webhook", { enabled: true, ...hook });
      }
      onDone();
    } catch (err) {
      setNotice({
        text: err instanceof Error ? err.message : String(err),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings-form" onSubmit={save}>
      <h2>
        <PlugsConnectedIcon size={20} />
        {tr("setup.channel.title")}
      </h2>
      <p className="muted">{tr("setup.channel.body")}</p>
      <div className="setup-channel-grid">
        {(["feishu", "github", "webhook", "none"] as const).map((id) => (
          <button
            type="button"
            key={id}
            className={`setup-channel-card ${choice === id ? "active" : ""}`}
            onClick={() => setChoice(id)}
          >
            <strong>{tr(`setup.channel.${id}`)}</strong>
            <small>{tr(`setup.channel.${id}Hint`)}</small>
          </button>
        ))}
      </div>
      {choice === "github" && (
        <>
          <label>
            {tr("setup.channel.githubToken")}
            <SecretInput
              type="password"
              required
              value={github.token}
              onChange={(e) => setGithub({ ...github, token: e.target.value })}
            />
          </label>
          <div className="form-columns">
            <label>
              {tr("setup.channel.githubRepo")}
              <input
                required
                placeholder="owner/repo"
                value={github.repo}
                onChange={(e) => setGithub({ ...github, repo: e.target.value })}
              />
            </label>
            <label>
              {tr("setup.channel.githubActor")}
              <input
                required
                pattern="[A-Za-z0-9\-]+"
                placeholder="octocat"
                value={github.actor}
                onChange={(e) =>
                  setGithub({ ...github, actor: e.target.value })
                }
              />
            </label>
          </div>
        </>
      )}
      {choice === "feishu" && (
        <>
          <div className="form-columns">
            <label>
              App ID
              <input
                required
                value={feishu.appId}
                onChange={(e) =>
                  setFeishu({ ...feishu, appId: e.target.value })
                }
              />
            </label>
            <label>
              App Secret
              <SecretInput
                required
                type="password"
                value={feishu.appSecret}
                onChange={(e) =>
                  setFeishu({ ...feishu, appSecret: e.target.value })
                }
              />
            </label>
          </div>
          <label>
            {tr("setup.channel.feishuChat")}
            <input
              required
              placeholder="oc_..."
              value={feishu.chatId}
              onChange={(e) => setFeishu({ ...feishu, chatId: e.target.value })}
            />
          </label>
          <label>
            {tr("adapter.field.feishuBotOpenId")}
            <small>{tr("ops.groupHint")}</small>
            <input
              placeholder="ou_..."
              value={feishu.botOpenId}
              onChange={(e) =>
                setFeishu({ ...feishu, botOpenId: e.target.value })
              }
            />
          </label>
        </>
      )}
      {choice === "webhook" && (
        <>
          <p className="muted">{tr("setup.channel.webhookNote")}</p>
          {(["secret", "callbackUrl", "outboundSecret"] as const).map((key) => (
            <label key={key}>
              {tr(
                key === "secret"
                  ? "adapter.field.webhookSecret"
                  : key === "callbackUrl"
                    ? "adapter.field.webhookCallback"
                    : "adapter.field.webhookOutbound",
              )}
              <SecretInput
                required
                type={key === "callbackUrl" ? "url" : "password"}
                value={hook[key]}
                onChange={(e) => setHook({ ...hook, [key]: e.target.value })}
              />
            </label>
          ))}
        </>
      )}
      {notice && <div className="error-banner">{notice.text}</div>}
      <StepNav onSkip={onSkip} onBack={onBack}>
        <Button type="submit" disabled={busy}>
          {busy
            ? tr("common.saving")
            : choice === "none"
              ? tr("setup.next")
              : tr("setup.channel.save")}
        </Button>
      </StepNav>
    </form>
  );
}

function CatalogStep({
  kind,
  agentChoice = [],
  onDone,
  onSkip,
  onBack,
}: {
  kind: "agents" | "skills";
  /** Agents chosen in the previous step; their skill refs are preselected. */
  agentChoice?: string[];
  onDone: (selected: string[]) => void;
  onSkip: () => void;
  onBack: () => void;
}) {
  useLocale();
  const [catalog, setCatalog] = useState<{
    definitions: { id: string; description: string; skills: string[] }[];
    skills: { name: string; description: string }[];
  } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  const recommended =
    kind === "agents" ? ["coding", "research", "coordinator"] : [];

  useEffect(() => {
    void api.seedCatalog().then((c) => {
      setCatalog(c);
      if (kind === "agents") {
        setSelected(
          c.definitions.map((d) => d.id).filter((e) => recommended.includes(e)),
        );
      } else {
        // Skills referenced by the agents chosen one step earlier are
        // preselected; anything else stays opt-in.
        const referenced = new Set(
          c.definitions
            .filter((d) => agentChoice.includes(d.id))
            .flatMap((d) => d.skills),
        );
        setSelected(
          c.skills.map((sk) => sk.name).filter((name) => referenced.has(name)),
        );
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const entries =
    kind === "agents"
      ? (catalog?.definitions ?? []).map((d) => ({
          key: d.id,
          description: d.description,
        }))
      : (catalog?.skills ?? []).map((sk) => ({
          key: sk.name,
          description: sk.description,
        }));
  const referencedSkills = new Set(
    kind === "skills"
      ? (catalog?.definitions ?? [])
          .filter((d) => agentChoice.includes(d.id))
          .flatMap((d) => d.skills)
      : [],
  );

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await api.importSeed(
        kind === "agents" ? { definitions: selected } : { skills: selected },
      );
      onDone(selected);
    } catch (err) {
      setNotice({
        text: err instanceof Error ? err.message : String(err),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-form">
      <h2>
        {kind === "agents" ? <RobotIcon size={20} /> : <BooksIcon size={20} />}
        {tr(`setup.${kind}.title`)}
      </h2>
      <p className="muted">{tr(`setup.${kind}.body`)}</p>
      {!catalog && (
        <div className="loading-state">
          <CircleNotchIcon className="spin" size={20} />
        </div>
      )}
      {catalog && (
        <div className="setup-catalog-grid">
          {[...entries]
            .sort(
              (a, b) =>
                Number(selected.includes(b.key)) -
                  Number(selected.includes(a.key)) ||
                a.key.localeCompare(b.key),
            )
            .map((entry) => {
              const active = selected.includes(entry.key);
              return (
                <button
                  type="button"
                  key={entry.key}
                  className={`setup-catalog-card ${active ? "active" : ""}`}
                  aria-pressed={active}
                  onClick={() =>
                    setSelected(
                      active
                        ? selected.filter((x) => x !== entry.key)
                        : [...selected, entry.key],
                    )
                  }
                >
                  <span className="setup-catalog-head">
                    <strong>{entry.key}</strong>
                    <span className="setup-catalog-check">
                      {active ? "✓" : ""}
                    </span>
                  </span>
                  <small>{tr(entry.description)}</small>
                  <span className="setup-catalog-tags">
                    {recommended.includes(entry.key) && (
                      <span className="model-usage">
                        {tr("setup.recommended")}
                      </span>
                    )}
                    {kind === "skills" && referencedSkills.has(entry.key) && (
                      <span className="model-usage">
                        {tr("setup.referenced")}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
        </div>
      )}
      {notice && <div className="error-banner">{notice.text}</div>}
      <StepNav onSkip={onSkip} onBack={onBack}>
        <Button
          type="button"
          disabled={busy || !catalog}
          onClick={() => void save()}
        >
          {busy
            ? tr("common.saving")
            : tr(`setup.${kind}.import`, { v0: selected.length })}
        </Button>
      </StepNav>
    </div>
  );
}

function DoneStep({
  skipped,
  onEnter,
}: {
  skipped: string[];
  onEnter: () => void;
}) {
  useLocale();
  const [busy, setBusy] = useState(false);
  const missingProvider = skipped.includes("provider");
  return (
    <div className="settings-form">
      <h2>
        <CheckCircleIcon size={22} />
        {tr("setup.done.title")}
      </h2>
      <p className="muted">{tr("setup.done.body")}</p>
      {missingProvider && (
        <div className="error-banner">{tr("setup.done.noProvider")}</div>
      )}
      {skipped.length > 0 && !missingProvider && (
        <p className="muted">
          {tr("setup.done.skippedList", {
            v0: skipped.map((s) => tr(`setup.step.${s}`)).join("、"),
          })}
        </p>
      )}
      <StepNav>
        <Button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void api.setupComplete().finally(onEnter);
          }}
        >
          {tr("setup.done.enter")}
        </Button>
      </StepNav>
    </div>
  );
}
