import { DropdownMenu } from "radix-ui";
import { useConfirm } from "@/components/ui/form-context";
import { t as tr, useLocale } from "./i18n";
import { AboutDialog } from "./components/AboutDialog";
import { DeliveryIssues } from "./pages/DeliveryIssues";
import { SeedPicker } from "./components/SeedPicker";
import { Readiness } from "./components/Readiness";
import { ConnectionsPage } from "./pages/ConnectionsPage";
import { SkillsPage } from "./pages/SkillsPage";
import { TasksPage } from "./pages/TasksPage";
import { TaskList } from "./components/TaskList";
import { shortId, time } from "./lib/presentation";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ActivityIcon,
  ArrowClockwiseIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  ArrowsSplitIcon,
  BooksIcon,
  CaretDownIcon,
  CaretRightIcon,
  CaretUpIcon,
  CheckCircleIcon,
  CircleNotchIcon,
  CommandIcon,
  ClockIcon,
  CubeIcon,
  GridFourIcon,
  CpuIcon,
  GearSixIcon,
  KeyIcon,
  ListIcon,
  MagnifyingGlassIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  PlusIcon,
  PlugsConnectedIcon,
  RobotIcon,
  ShieldCheckIcon,
  SparkleIcon,
  SquaresFourIcon,
  StackIcon,
  ArchiveIcon,
  WarningCircleIcon,
  XIcon,
  SignOutIcon,
  InfoIcon,
} from "@phosphor-icons/react";
import {
  api,
  setToken,
  ApiError,
  getToken,
  subscribeEvents,
  type Overview,
  type SetupStatus,
  type AgentDefinition,
} from "./api";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import { DetailPanel, type Selection } from "./components/Details";
import { AgentEditor } from "./components/AgentEditor";
import { AgentArchitectDialog } from "./components/AgentArchitectDialog";
import { modelRef, useSettings } from "./lib/modelref";
import { SetupWizard } from "./components/SetupWizard";
import { LoginScreen } from "./components/LoginScreen";
const ConsolePage = lazy(() =>
  import("./pages/ConsolePage").then((module) => ({
    default: module.ConsolePage,
  })),
);
const SystemPage = lazy(() =>
  import("./pages/SystemPage").then((module) => ({
    default: module.SystemPage,
  })),
);
const ProvidersPage = lazy(() =>
  import("./pages/ProvidersPage").then((module) => ({
    default: module.ProvidersPage,
  })),
);
const RouterPage = lazy(() =>
  import("./pages/RouterPage").then((module) => ({
    default: module.RouterPage,
  })),
);
const AutomationPage = lazy(() =>
  import("./pages/AutomationPage").then((m) => ({ default: m.AutomationPage })),
);
const AppsPage = lazy(() =>
  import("./pages/AppsPage").then((module) => ({
    default: module.AppsPage,
  })),
);
const EnvironmentsPage = lazy(() =>
  import("./pages/EnvironmentsPage").then((module) => ({
    default: module.EnvironmentsPage,
  })),
);
const VaultsPage = lazy(() =>
  import("./pages/VaultsPage").then((module) => ({
    default: module.VaultsPage,
  })),
);
const FlowCanvas = lazy(() =>
  import("./components/FlowCanvas").then((module) => ({
    default: module.FlowCanvas,
  })),
);
import {
  EventFeed,
  PageHeading,
  SectionTitle,
  EmptyState,
  Status,
} from "./components/shared";
type Page =
  | "trace"
  | "issues"
  | "overview"
  | "console"
  | "tasks"
  | "router"
  | "agents"
  | "environments"
  | "vaults"
  | "skills"
  | "connections"
  | "apps"
  | "schedules"
  | "providers"
  | "system";
const pages: {
  id: Page;
  label: string;
  icon: typeof ActivityIcon;
  group: string;
}[] = [
  {
    id: "overview",
    label: "nav.overview",
    icon: SquaresFourIcon,
    group: "nav.groupWorkspace",
  },
  {
    id: "tasks",
    label: "nav.tasks",
    icon: StackIcon,
    group: "nav.groupWorkspace",
  },
  {
    id: "trace",
    label: "nav.trace",
    icon: ListIcon,
    group: "nav.groupWorkspace",
  },
  {
    id: "issues",
    label: "nav.issues",
    icon: WarningCircleIcon,
    group: "nav.groupWorkspace",
  },
  {
    id: "agents",
    label: "nav.agents",
    icon: RobotIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "router",
    label: "nav.router",
    icon: ArrowsSplitIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "environments",
    label: "nav.environments",
    icon: CubeIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "vaults",
    label: "nav.vaults",
    icon: KeyIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "skills",
    label: "nav.skills",
    icon: BooksIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "apps",
    label: "nav.apps",
    icon: GridFourIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "providers",
    label: "nav.providers",
    icon: CpuIcon,
    group: "nav.groupCapabilities",
  },
  {
    id: "connections",
    label: "nav.connections",
    icon: PlugsConnectedIcon,
    group: "nav.groupAccess",
  },
  {
    id: "schedules",
    label: "nav.automation",
    icon: ClockIcon,
    group: "nav.groupAccess",
  },
  {
    id: "console",
    label: "nav.console",
    icon: PaperPlaneTiltIcon,
    group: "nav.groupAccess",
  },
];
function initialPage(): Page {
  const hash = location.hash.slice(1).split("?")[0];
  if (hash === "workers") return "agents";
  if (hash === "extensions" || hash === "mcp") return "apps";
  if (hash === "repos") return "schedules";
  return [...pages.map((p) => p.id), "system"].includes(hash)
    ? (hash as Page)
    : "overview";
}
export default function App() {
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [authed, setAuthed] = useState(() => !!getToken());
  const [booted, setBooted] = useState(false);

  useEffect(() => {
    void api
      .setupStatus()
      .then((status) => setSetup(status))
      .catch(() =>
        setSetup({
          completed: true,
          skipped: [],
          hasOwner: false,
          ready: false,
        }),
      )
      .finally(() => setBooted(true));
  }, []);

  if (!booted || !setup) {
    return (
      <div className="page-loading setup-loading">
        <CircleNotchIcon className="spin" size={26} />
      </div>
    );
  }
  if (!setup.completed) {
    return (
      <SetupWizard
        status={setup}
        onDone={() => {
          setSetup({ ...setup, completed: true });
          setAuthed(true);
        }}
      />
    );
  }
  // Legacy headless installs without an owner keep the pre-account behavior.
  if (setup.hasOwner && !authed) {
    return <LoginScreen onLogin={() => setAuthed(true)} />;
  }
  return <Shell onAuthLost={() => setAuthed(false)} />;
}

function Shell({ onAuthLost }: { onAuthLost: () => void }) {
  useLocale();
  const settings = useSettings();
  const [ownerName, setOwnerName] = useState("");
  const ask = useConfirm();
  const [loggingOut, setLoggingOut] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await api.logout().catch(() => {});
    } finally {
      setToken("");
      onAuthLost();
    }
  };
  useEffect(() => {
    void api
      .authMe()
      .then((me) => setOwnerName(me.owner?.username ?? ""))
      .catch(() => setOwnerName(""));
  }, []);
  const [page, setPage] = useState<Page>(initialPage);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [consoleAgent, setConsoleAgent] = useState("");
  const [editingAgent, setEditingAgent] = useState<
    { definition: AgentDefinition | null } | undefined
  >(undefined);
  const [architectOpen, setArchitectOpen] = useState(false);
  const [agentQuery, setAgentQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [filters, setFilters] = useState({
    filter: "all",
    source: "",
    agent: "",
    search: "",
  });
  const [query, setQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [heroCollapsed, setHeroCollapsed] = useState(() => {
    try {
      return (
        localStorage.getItem("opensuperagent.overviewHero") === "collapsed"
      );
    } catch {
      return false;
    }
  });
  const toggleHero = useCallback(() => {
    setHeroCollapsed((v) => {
      try {
        localStorage.setItem(
          "opensuperagent.overviewHero",
          !v ? "collapsed" : "expanded",
        );
      } catch {
        /* storage unavailable */
      }
      return !v;
    });
  }, []);
  const [toast, setToast] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const fetching = useRef(false);
  const mounted = useRef(true);
  const notify = useCallback(
    (text: string, isError = false) => setToast({ text, error: isError }),
    [],
  );
  const refresh = useCallback(async () => {
    if (fetching.current) return;
    fetching.current = true;
    try {
      const result = await api.overview();
      if (mounted.current) {
        setData(result);
        setError("");
        if (getToken()) setConnected(true);
      }
    } catch (e) {
      if (mounted.current) {
        setError(e instanceof Error ? e.message : String(e));
        setConnected(false);
        if (e instanceof ApiError && e.status === 401) onAuthLost();
      }
    } finally {
      fetching.current = false;
      if (mounted.current) setRefreshing(false);
    }
  }, [onAuthLost]);
  useEffect(() => {
    mounted.current = true;
    void Promise.resolve().then(refresh);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeEvents(() => {
      clearTimeout(timeout);
      timeout = setTimeout(() => void refresh(), 250);
    }, setConnected);
    const interval = setInterval(() => void refresh(), 5000);
    return () => {
      mounted.current = false;
      unsubscribe();
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [refresh]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        if (
          document.querySelector(
            '[role="alertdialog"], [role="dialog"]:not(.search-dialog)',
          )
        )
          return;
        setSearchOpen((v) => !v);
      }
    };
    function upgradeBookmark() {
      const hash = location.hash.replace(/^#workers(?=\?|$)/, "#agents");
      if (hash !== location.hash) history.replaceState(history.state, "", hash);
    }
    upgradeBookmark();
    const onHash = () => {
      upgradeBookmark();
      setPage(initialPage());
      setEditingAgent(undefined);
      setSidebarOpen(false);
      // Detail panels are page-scoped overlays: leaving the page closes them
      // instead of letting them float over unrelated content.
      setSelection(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("hashchange", onHash);
    };
  }, []);
  const navigate = useCallback((next: string) => {
    const valid = [...pages.map((p) => p.id), "system"].includes(next);
    if (valid) {
      location.hash = next;
      setPage(next as Page);
      setSidebarOpen(false);
      setSelection(null);
    }
  }, []);
  const openAgent = useCallback(
    (id: string) => setSelection({ kind: "agent", id }),
    [],
  );
  const openSkill = useCallback(
    (id: string) => setSelection({ kind: "skill", id }),
    [],
  );
  const openTask = useCallback(
    (id: string) => setSelection({ kind: "task", id }),
    [],
  );
  const channels =
    data?.sources.filter(
      (s) => s.configured && s.implemented && s.id !== "console",
    ) ?? [];
  const degraded = channels.filter((s) => s.transport !== "available").length;
  const agents =
    data?.definitions.filter((d) =>
      [d.id, tr(d.description), ...d.skills]
        .join(" ")
        .toLowerCase()
        .includes(agentQuery.trim().toLowerCase()),
    ) ?? [];
  const currentNav = pages.find((p) => p.id === page);
  const title = tr(currentNav?.label ?? "nav.system");
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        {tr("shell.skipToContent")}{" "}
      </a>
      {sidebarOpen && (
        <button
          className="sidebar-scrim"
          aria-label={tr("nav.close")}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside
        id="workspace-sidebar"
        className={`sidebar ${sidebarOpen ? "open" : ""}`}
      >
        <a className="brand" href="#overview">
          <span className="brand-mark">
            <CommandIcon size={22} weight="bold" />
          </span>
          <span>
            <strong>OpenSuperAgent</strong>
          </span>
        </a>
        <nav aria-label={tr("nav.main")}>
          {[
            "nav.groupWorkspace",
            "nav.groupCapabilities",
            "nav.groupAccess",
          ].map((group) => (
            <div className="nav-group" key={group}>
              <div className="nav-group-label">{tr(group)}</div>
              {pages
                .filter((p) => p.group === group)
                .map((item) => (
                  <a
                    key={item.id}
                    className={`nav-item ${page === item.id ? "active" : ""}`}
                    href={`#${item.id}`}
                    aria-current={page === item.id ? "page" : undefined}
                  >
                    <item.icon size={19} />
                    <span>{tr(item.label)}</span>
                    {item.id === "tasks" && !!data?.stats.open && (
                      <b className="nav-count">{data.stats.open}</b>
                    )}
                    {item.id === "issues" && !!data?.stats.deliveryIssues && (
                      <b className="nav-count">{data.stats.deliveryIssues}</b>
                    )}
                    {item.id === "skills" && (
                      <span className="nav-number">
                        {data?.skills.length ?? 0}
                      </span>
                    )}
                    {item.id === "agents" && (
                      <span className="nav-number">
                        {data?.definitions.length ?? 0}
                      </span>
                    )}
                  </a>
                ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <a
            href="#system"
            className={`nav-item ${page === "system" ? "active" : ""}`}
          >
            <GearSixIcon size={19} />
            {tr("nav.system")}{" "}
          </a>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <Button
              variant="ghost"
              size="icon"
              className="mobile-menu"
              aria-label={tr("nav.open")}
              aria-expanded={sidebarOpen}
              aria-controls="workspace-sidebar"
              onClick={() => setSidebarOpen(true)}
            >
              <ListIcon />
            </Button>
            <span>{tr(currentNav?.group ?? "nav.groupWorkspace")}</span>
            <CaretRightIcon size={12} />
            <b>{title}</b>
          </div>
          <div className="topbar-actions">
            <button
              className="search-trigger"
              onClick={() => setSearchOpen(true)}
            >
              <MagnifyingGlassIcon size={16} />
              <span>{tr("shell.searchPlaceholder")}</span>
              <kbd>⌘ K</kbd>
            </button>
            <span className="topbar-divider" />
            <Button
              variant="ghost"
              size="icon"
              aria-label={tr("shell.refresh")}
              disabled={refreshing}
              onClick={() => {
                setRefreshing(true);
                void refresh();
              }}
            >
              <ArrowClockwiseIcon className={refreshing ? "spin" : ""} />
            </Button>
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className="user-avatar small user-menu-trigger"
                  aria-label={tr("shell.accountMenu")}
                >
                  {(ownerName || tr("nav.owner")).slice(0, 1).toUpperCase()}
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="user-menu-pop"
                  align="end"
                  sideOffset={8}
                  collisionPadding={12}
                >
                  <div className="user-menu-head">
                    <span className="user-avatar small">
                      {(ownerName || tr("nav.owner")).slice(0, 1).toUpperCase()}
                    </span>
                    <div>
                      <b>{ownerName || tr("nav.owner")}</b>
                      <small>{tr("shell.accountOwner")}</small>
                    </div>
                  </div>

                  <DropdownMenu.Item
                    className="user-menu-item"
                    onSelect={() => navigate("system")}
                  >
                    <GearSixIcon size={15} />
                    {tr("nav.system")}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="user-menu-item"
                    onSelect={() => setAboutOpen(true)}
                  >
                    <InfoIcon size={15} />
                    {tr("shell.about")}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="user-menu-item danger"
                    disabled={loggingOut}
                    onSelect={() => void handleLogout()}
                  >
                    <SignOutIcon size={15} />
                    {loggingOut ? tr("shell.loggingOut") : tr("shell.logout")}
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} />
        </header>
        <main id="main" className="main-content">
          {error && (
            <div className="error-banner" role="alert">
              <WarningCircleIcon />
              {error}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refresh()}
              >
                {tr("shell.retry")}{" "}
              </Button>
            </div>
          )}
          {!data && !error && (
            <div className="page-loading">
              <CircleNotchIcon className="spin" size={26} />
              <p>{tr("shell.connectingWorkspace")}</p>
            </div>
          )}
          {data && (
            <>
              {page === "overview" && (
                <>
                  {heroCollapsed ? (
                    <div className="page-heading-compact">
                      <span className="page-eyebrow">OPERATIONS</span>
                      <span className="heading-actions">
                        <Button
                          onClick={() => (location.hash = "#console")}
                          className="primary-action"
                        >
                          <PlusIcon />
                          {tr("nav.console")}{" "}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={toggleHero}
                          aria-label={tr("overview.expandHero")}
                        >
                          <CaretDownIcon />
                        </Button>
                      </span>
                    </div>
                  ) : (
                    <PageHeading
                      eyebrow="OPERATIONS"
                      title={tr("overview.title")}
                      description={tr("overview.description")}
                      action={
                        <span className="heading-actions">
                          <Button
                            onClick={() => (location.hash = "#console")}
                            className="primary-action"
                          >
                            <PlusIcon />
                            {tr("nav.console")}{" "}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={toggleHero}
                            aria-label={tr("overview.collapseHero")}
                          >
                            <CaretUpIcon />
                          </Button>
                        </span>
                      }
                    />
                  )}
                  <Readiness data={data} />
                  <div className="stats-strip">
                    <Stat
                      label={tr("ops.agent")}
                      value={data.definitions.length}
                      detail={tr("overview.statAgentsDetail", {
                        v0: data.stats.capacity,
                      })}
                      icon={RobotIcon}
                      onClick={() => navigate("agents")}
                    />
                    <Stat
                      label={tr("ops.channelCount")}
                      value={channels.length}
                      detail={
                        degraded
                          ? tr("ops.channelError", { v0: degraded })
                          : tr("ops.history", {
                              v0: channels.reduce((sum, s) => sum + s.count, 0),
                            })
                      }
                      icon={PlugsConnectedIcon}
                      onClick={() => navigate("connections")}
                    />
                    <Stat
                      label={tr("overview.statOpen")}
                      value={data.stats.open}
                      detail={tr("overview.statOpenDetail", {
                        v0: data.stats.active,
                      })}
                      icon={StackIcon}
                      onClick={() => {
                        setFilters({
                          filter: "open",
                          agent: "",
                          source: "",
                          search: "",
                        });
                        navigate("tasks");
                      }}
                    />
                    <Stat
                      label={tr("nav.issues")}
                      value={data.stats.deliveryIssues}
                      detail={tr("ops.issueDetail", {
                        v0: data.stats.pendingDeliveries,
                      })}
                      icon={WarningCircleIcon}
                      onClick={() => navigate("issues")}
                    />
                  </div>
                  <section className="flow-panel">
                    <Suspense
                      fallback={
                        <div className="flow-canvas loading-state">
                          {tr("overview.flowLoading")}{" "}
                        </div>
                      }
                    >
                      <FlowCanvas
                        data={data}
                        onNavigate={navigate}
                        onAgent={openAgent}
                        onTask={openTask}
                        onTasks={(filter) => {
                          setFilters({
                            filter,
                            agent: "",
                            source: "",
                            search: "",
                          });
                          navigate("tasks");
                        }}
                      />
                    </Suspense>
                  </section>
                  <div className="overview-bottom">
                    <section className="panel recent-tasks">
                      <SectionTitle
                        title={tr("overview.recentTasks")}
                        meta={tr("overview.recentTasksMeta", {
                          v0: data.tasks.length,
                        })}
                        action={
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setFilters({
                                filter: "all",
                                agent: "",
                                source: "",
                                search: "",
                              });
                              navigate("tasks");
                            }}
                          >
                            {tr("common.allTasks")} <ArrowRightIcon />
                          </Button>
                        }
                      />
                      <TaskList
                        tasks={data.tasks.slice(0, 5)}
                        onTask={openTask}
                        compact
                        onCreate={() => (location.hash = "#console")}
                      />
                    </section>
                    <section className="panel recent-events">
                      <SectionTitle
                        title={tr("overview.liveFeed")}
                        meta={
                          <span className="live-label">
                            <i />
                            LIVE
                          </span>
                        }
                      />
                      <EventFeed
                        events={data.events}
                        onTask={openTask}
                        compact
                      />
                    </section>
                  </div>
                </>
              )}
              {["tasks", "console", "router"].includes(page) && (
                <Readiness data={data} external={false} />
              )}
              {page === "issues" && (
                <DeliveryIssues data={data} notify={notify} refresh={refresh} />
              )}
              {page === "tasks" && (
                <TasksPage
                  filters={filters}
                  onFilter={setFilters}
                  data={data}
                  onTask={openTask}
                  onCreate={() => (location.hash = "#console")}
                />
              )}
              {page === "router" && (
                <Suspense
                  fallback={
                    <div className="page-loading">
                      <CircleNotchIcon className="spin" size={26} />
                    </div>
                  }
                >
                  <RouterPage
                    key={location.hash}
                    initialRun={new URLSearchParams(
                      location.hash.split("?")[1],
                    ).get("run")}
                    data={data}
                    onTask={openTask}
                    onAgent={openAgent}
                    refresh={refresh}
                    notify={notify}
                  />
                </Suspense>
              )}
              {page === "agents" && (
                <>
                  <PageHeading
                    eyebrow="AGENTS"
                    title={tr("agents.title")}
                    description={tr("agents.description")}
                    action={
                      <span className="heading-actions">
                        <span className="subtle-tag">
                          <RobotIcon size={15} />
                          {data.definitions.length}{" "}
                          {tr("agents.countDefinitions")}{" "}
                        </span>
                        <SeedPicker
                          data={data}
                          notify={notify}
                          refresh={refresh}
                        />
                        <Button
                          variant="outline"
                          onClick={() => setEditingAgent({ definition: null })}
                        >
                          <PlusIcon />
                          {tr("agents.manualAdd")}
                        </Button>
                        <Button onClick={() => setArchitectOpen(true)}>
                          <SparkleIcon />
                          {tr("architect.cta")}
                        </Button>
                      </span>
                    }
                  />
                  {!!data.definitions.length && (
                    <div className="ops-search">
                      <MagnifyingGlassIcon />
                      <input
                        placeholder={tr("ops.search")}
                        aria-label={tr("ops.search")}
                        type="search"
                        value={agentQuery}
                        onChange={(e) => setAgentQuery(e.target.value)}
                      />
                    </div>
                  )}
                  {!agents.length && !!data.definitions.length && (
                    <EmptyState title={tr("ops.noMatch")} />
                  )}
                  <div className="catalog-grid">
                    {agents.map((d) => {
                      const tasks = data.tasks.filter(
                        (t) => t.definition.id === d.id,
                      );
                      return (
                        <div className="agent-card" key={d.id}>
                          <div className="agent-card-top">
                            <span className="object-icon teal">
                              <RobotIcon size={26} />
                            </span>
                            <span className="agent-card-actions">
                              <Button
                                variant="ghost"
                                size="sm"
                                title={tr("agents.use", { v0: d.id })}
                                aria-label={tr("agents.use", { v0: d.id })}
                                onClick={() => {
                                  setConsoleAgent(d.id);
                                  navigate("console");
                                }}
                              >
                                <PaperPlaneTiltIcon />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                title={tr("agents.edit")}
                                aria-label={tr("agents.edit")}
                                onClick={() =>
                                  setEditingAgent({ definition: d })
                                }
                              >
                                <PencilSimpleIcon />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                title={tr("agents.delete")}
                                aria-label={tr("agents.delete")}
                                onClick={async () => {
                                  if (
                                    !(await ask({
                                      message: tr("agents.deleteConfirm", {
                                        v0: d.id,
                                      }),
                                      action: tr("agents.delete"),
                                      danger: true,
                                    }))
                                  )
                                    return;
                                  void api
                                    .deleteDefinition(d.id)
                                    .then(() => refresh())
                                    .catch((err) => notify(String(err), true));
                                }}
                              >
                                <ArchiveIcon />
                              </Button>
                              <ArrowUpRightIcon size={19} />
                            </span>
                          </div>
                          {/* Stretched-link pattern: the title is the single
                              semantic control; its ::after overlay covers the
                              whole card so pointer users keep the large click
                              target while edit/delete stay separate controls. */}
                          <h2>
                            <button
                              type="button"
                              className="agent-card-open"
                              aria-label={tr("agents.openDetail", {
                                v0: d.id,
                              })}
                              onClick={() => openAgent(d.id)}
                            >
                              {d.id}
                            </button>
                          </h2>
                          <p>{tr(d.description)}</p>
                          <div className="agent-model">
                            <CpuIcon size={15} />
                            {(() => {
                              const ref = modelRef(d, settings);
                              return (
                                <span>
                                  {ref.primary}
                                  {ref.secondary && (
                                    <small className="agent-model-resolved">
                                      {ref.secondary}
                                    </small>
                                  )}
                                </span>
                              );
                            })()}
                          </div>
                          <div className="agent-capabilities">
                            <span>
                              {d.tools.length} {tr("agents.countTools")}
                            </span>
                            <span>
                              {d.skills.length} {tr("agents.countSkillRefs")}
                            </span>
                            <span>
                              {d.mcpServers?.length ?? 0}{" "}
                              {tr("agents.appCount")}
                            </span>
                          </div>
                          <div className="agent-skills">
                            {d.environmentId && (
                              <span className="agent-app" key="env-badge">
                                <CubeIcon size={12} />
                                {d.environmentId}
                              </span>
                            )}
                            {!!d.vaultIds?.length && (
                              <span className="agent-app" key="vault-badge">
                                <KeyIcon size={12} />
                                {d.vaultIds.length} {tr("vaults.count")}
                              </span>
                            )}
                            {d.mcpServers?.map((id) => {
                              const app = settings?.mcpServers?.find(
                                (s) => s.id === id,
                              );
                              return (
                                <span className="agent-app" key={"app-" + id}>
                                  <GridFourIcon size={12} />
                                  {app?.name ?? id}
                                  {app &&
                                    !app.enabled &&
                                    " · " + tr("apps.disabled")}
                                </span>
                              );
                            })}
                            {d.skills.map((s) => (
                              <span key={s}>{s}</span>
                            ))}
                          </div>
                          <div className="agent-card-footer">
                            <span>
                              <i
                                className={
                                  data.agent === "unconfigured"
                                    ? "state-dot"
                                    : "state-dot running"
                                }
                              />
                              {data.agent === "unconfigured"
                                ? tr("ops.needModel")
                                : tr("common.enabled")}
                            </span>
                            <button
                              className="ops-agent-tasks"
                              onClick={() => {
                                setFilters({
                                  filter: "all",
                                  agent: d.id,
                                  source: "",
                                  search: "",
                                });
                                navigate("tasks");
                              }}
                            >
                              {
                                tasks.filter((t) =>
                                  ["active", "waiting", "pending"].includes(
                                    t.status,
                                  ),
                                ).length
                              }{" "}
                              {tr("agents.tasksActive")} {tasks.length}{" "}
                              {tr("common.count.tasks")} ↗
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {!!data.inactiveDefinitions.length && (
                    <details className="ops-archived">
                      <summary>
                        {tr("ops.archived")} · {data.inactiveDefinitions.length}
                      </summary>
                      <p>{tr("ops.archiveHint")}</p>
                      {data.inactiveDefinitions.map((d) => (
                        <div key={d.id}>
                          <strong>{d.id}</strong>
                          <span>{tr(d.description)}</span>
                          <Button
                            variant="outline"
                            onClick={() => setEditingAgent({ definition: d })}
                          >
                            {tr("ops.restore")}
                          </Button>
                        </div>
                      ))}
                    </details>
                  )}
                  <AgentArchitectDialog
                    open={architectOpen}
                    onOpenChange={setArchitectOpen}
                    onCreated={(res) => {
                      notify(
                        res.buildError
                          ? `${tr("architect.doneTitle", { v0: res.agentId })} (${res.buildError})`
                          : tr("architect.doneTitle", { v0: res.agentId }),
                        Boolean(res.buildError),
                      );
                      void refresh();
                    }}
                    onTestAgent={(agentId) => {
                      setConsoleAgent(agentId);
                      navigate("console");
                    }}
                  />
                  {editingAgent && (
                    <AgentEditor
                      existingIds={[
                        ...data.definitions,
                        ...data.inactiveDefinitions,
                      ].map((d) => d.id)}
                      restoring={data.inactiveDefinitions.some(
                        (d) => d.id === editingAgent.definition?.id,
                      )}
                      definition={editingAgent.definition}
                      skills={data.skills.map((skill) => skill.name)}
                      skillDescriptions={Object.fromEntries(
                        data.skills.map((skill) => [
                          skill.name,
                          skill.description,
                        ]),
                      )}
                      profiles={[
                        ...new Set(data.definitions.map((d) => d.model)),
                      ]}
                      open={editingAgent !== undefined}
                      onOpenChange={(open) => {
                        if (!open) setEditingAgent(undefined);
                      }}
                      onSaved={() => {
                        setEditingAgent(undefined);
                        notify(tr("agents.saved"));
                        void refresh();
                      }}
                    />
                  )}
                  {!data.definitions.length && (
                    <EmptyState title={tr("agents.empty")}>
                      {tr("agents.emptyHint")}{" "}
                    </EmptyState>
                  )}
                  <div className="architecture-note">
                    <ShieldCheckIcon size={22} />
                    <div>
                      <h3>{tr("agents.noteTitle")}</h3>
                      <p>{tr("agents.noteBody")} </p>
                    </div>
                  </div>
                </>
              )}
              {page === "skills" && (
                <SkillsPage
                  data={data}
                  onSkill={openSkill}
                  onAgent={openAgent}
                  refresh={refresh}
                  notify={notify}
                />
              )}
              {(page === "connections" || page === "trace") && (
                <ConnectionsPage
                  trace={page === "trace"}
                  data={data}
                  onSelect={setSelection}
                  onTask={openTask}
                />
              )}
              {page === "console" && data && (
                <ConsolePage
                  draft={draft}
                  setDraft={setDraft}
                  agentId={consoleAgent}
                  setAgentId={setConsoleAgent}
                  data={data}
                  onTask={(id) => setSelection({ kind: "task", id })}
                  onChanged={() => void refresh()}
                />
              )}
              {(page === "apps" || page === "schedules" || page === "environments" || page === "vaults") && (
                <Suspense
                  fallback={
                    <div className="loading-state">{tr("shell.loading")}</div>
                  }
                >
                  {page === "apps" ? (
                    <AppsPage
                      data={data}
                      notify={notify}
                      onAgent={openAgent}
                      onChanged={() => void refresh()}
                    />
                  ) : page === "environments" ? (
                    <EnvironmentsPage
                      data={data}
                      notify={notify}
                      onAgent={openAgent}
                      onTask={openTask}
                      onChanged={() => void refresh()}
                    />
                  ) : page === "vaults" ? (
                    <VaultsPage
                      data={data}
                      notify={notify}
                      onAgent={openAgent}
                      onChanged={() => void refresh()}
                    />
                  ) : (
                    <AutomationPage
                      data={data}
                      notify={notify}
                      onTask={openTask}
                      onChanged={() => void refresh()}
                    />
                  )}
                </Suspense>
              )}
              {page === "providers" && (
                <Suspense
                  fallback={
                    <div className="loading-state">{tr("shell.loading")}</div>
                  }
                >
                  <ProvidersPage data={data} />
                </Suspense>
              )}
              {page === "system" && (
                <Suspense
                  fallback={
                    <div className="loading-state">{tr("shell.loading")}</div>
                  }
                >
                  <SystemPage data={data} />
                </Suspense>
              )}
            </>
          )}
          <footer className="page-footer">
            <span>
              OpenSuperAgent <span> / </span> {tr("shell.footerTagline")}{" "}
            </span>
            <span>
              <span
                className={`state-dot ${!error && connected ? "running" : ""}`}
              />
              {data
                ? tr("shell.updatedAt", { v0: time(data.generatedAt) })
                : tr("shell.waitingRuntime")}
            </span>
          </footer>
        </main>
      </div>
      {data && selection && (
        <DetailPanel
          key={`${selection.kind}:${selection.id}`}
          selection={selection}
          onClose={() => setSelection(null)}
          data={data}
          onSelect={setSelection}
          onRefresh={() => void refresh()}
          notify={notify}
        />
      )}
      <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
        <DialogContent className="search-dialog">
          <DialogHeader>
            <DialogTitle>{tr("shell.searchTitle")}</DialogTitle>
            <DialogDescription>
              {tr("shell.searchDescription")}{" "}
            </DialogDescription>
          </DialogHeader>
          <div className="search-input">
            <MagnifyingGlassIcon />
            <input
              autoFocus
              placeholder={tr("shell.searchInputPlaceholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={tr("shell.searchTitle")}
            />
          </div>
          <div className="search-results">
            {data && (
              <>
                {data.tasks
                  .filter((t) =>
                    `${t.id} ${t.objective}`
                      .toLowerCase()
                      .includes(query.toLowerCase()),
                  )
                  .slice(0, 8)
                  .map((t) => (
                    <button
                      key={t.id}
                      onClick={() => {
                        openTask(t.id);
                        setSearchOpen(false);
                      }}
                    >
                      <StackIcon />
                      <span>
                        <b>{t.objective}</b>
                        <small>
                          {tr("shell.taskPrefix")}
                          {shortId(t.id)}
                        </small>
                      </span>
                      <Status status={t.status} />
                    </button>
                  ))}
                {data.definitions
                  .filter((d) =>
                    `${d.id} ${tr(d.description)}`
                      .toLowerCase()
                      .includes(query.toLowerCase()),
                  )
                  .map((d) => (
                    <button
                      key={d.id}
                      onClick={() => {
                        openAgent(d.id);
                        setSearchOpen(false);
                      }}
                    >
                      <RobotIcon />
                      <span>
                        <b>{d.id}</b>
                        <small>{tr("common.agentDefinition")}</small>
                      </span>
                      <ArrowUpRightIcon />
                    </button>
                  ))}
                {data.skills
                  .filter((s) =>
                    `${s.name} ${s.description}`
                      .toLowerCase()
                      .includes(query.toLowerCase()),
                  )
                  .map((s) => (
                    <button
                      key={s.name}
                      onClick={() => {
                        openSkill(s.name);
                        setSearchOpen(false);
                      }}
                    >
                      <BooksIcon />
                      <span>
                        <b>{s.name}</b>
                        <small>{tr("nav.skills")}</small>
                      </span>
                      <ArrowUpRightIcon />
                    </button>
                  ))}
              </>
            )}
            <p className="search-hint">
              {query ? tr("shell.searchEnd") : tr("shell.searchNarrow")}{" "}
              {tr("shell.searchEsc")}{" "}
            </p>
          </div>
        </DialogContent>
      </Dialog>
      {toast && (
        <div
          className={`toast ${toast.error ? "toast-error" : ""}`}
          role={toast.error ? "alert" : "status"}
        >
          {toast.error ? <WarningCircleIcon /> : <CheckCircleIcon />}
          <span>{toast.text}</span>
          <button
            aria-label={tr("shell.closeToast")}
            onClick={() => setToast(null)}
          >
            <XIcon />
          </button>
        </div>
      )}
    </div>
  );
}
function Stat({
  label,
  value,
  detail,
  icon: Icon,
  onClick,
}: {
  onClick: () => void;
  label: string;
  value: number;
  detail: string;
  icon: typeof ActivityIcon;
}) {
  useLocale();
  return (
    <button type="button" onClick={onClick} className="stat">
      <div>
        <span>{tr(label)}</span>
        <Icon size={18} />
      </div>
      <strong>{value}</strong>
      <p>{detail}</p>
    </button>
  );
}
