import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Route, Routes, matchPath, useNavigate, useLocation } from 'react-router-dom';
import { Button, Drawer, Grid, Layout, Menu, Spin, Tooltip, Typography } from 'antd';
import {
  DashboardOutlined,
  BookOutlined,
  OrderedListOutlined,
  CalendarOutlined,
  SettingOutlined,
  DatabaseOutlined,
  ConsoleSqlOutlined,
  FileProtectOutlined,
  PartitionOutlined,
  CodeOutlined,
  BellOutlined,
  ApiOutlined,
  KeyOutlined,
  SunOutlined,
  MoonOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  SearchOutlined,
  HistoryOutlined,
} from "@ant-design/icons";
import { Logo } from "./components/Logo";
import { useTheme } from "./theme";
import { UnsavedChangesProvider } from './components/unsaved-changes-guard';
import { BorderBeam } from './components/magicui/border-beam';
import { ConsoleCommandMenu } from './components/console-command-menu';
import { DownloadCenter } from "./components/DownloadCenter";
import { ConsoleRefreshButton } from './components/console-refresh-button';
import { ConsoleBreadcrumb } from './components/console-breadcrumb';
import { EmptyState } from './components/EmptyState';
import { NAV_DESTINATIONS, NAV_GROUPS, resolveRoute } from './lib/navigation';

const { Sider, Content } = Layout;
const Dashboard = lazy(() => import('./pages/Dashboard').then((page) => ({ default: page.Dashboard })));
const Books = lazy(() => import('./pages/Books').then((page) => ({ default: page.Books })));
const BookDetail = lazy(() => import('./pages/BookDetail').then((page) => ({ default: page.BookDetail })));
const Runs = lazy(() => import('./pages/Runs').then((page) => ({ default: page.Runs })));
const RunDetail = lazy(() => import('./pages/RunDetail').then((page) => ({ default: page.RunDetail })));
const Schedules = lazy(() => import('./pages/Schedules').then((page) => ({ default: page.Schedules })));
const Scripts = lazy(() => import('./pages/Scripts').then((page) => ({ default: page.Scripts })));
const ScriptWorkbench = lazy(() => import('./pages/ScriptWorkbench').then((page) => ({ default: page.ScriptWorkbench })));
const SettingsPage = lazy(() => import('./pages/Settings').then((page) => ({ default: page.Settings })));
const Database = lazy(() => import('./pages/Database').then((page) => ({ default: page.Database })));
const Schemas = lazy(() => import('./pages/Schemas').then((page) => ({ default: page.Schemas })));
const SchemaRecords = lazy(() => import('./pages/SchemaRecords').then((page) => ({ default: page.SchemaRecords })));
const Flows = lazy(() => import('./pages/Flows').then((page) => ({ default: page.Flows })));
const FlowEditor = lazy(() => import('./pages/FlowEditor').then((page) => ({ default: page.FlowEditor })));
const FlowRunDetail = lazy(() => import('./pages/FlowRunDetail').then((page) => ({ default: page.FlowRunDetail })));
const FlowRuns = lazy(() => import('./pages/FlowRunDetail').then((page) => ({ default: page.FlowRuns })));
const BrowserEvents = lazy(() => import('./pages/BrowserEvents').then((page) => ({ default: page.BrowserEvents })));
const Llm = lazy(() => import('./pages/Llm').then((page) => ({ default: page.Llm })));
const ApiAccess = lazy(() => import('./pages/ApiAccess').then((page) => ({ default: page.ApiAccess })));

/**
 * Icons stay in the view layer: `lib/navigation.ts` owns labels, grouping,
 * routes and breadcrumbs, and this map is the only piece that is React.
 */
const NAV_ICONS: Record<string, ReactNode> = {
  '/': <DashboardOutlined aria-hidden="true" />,
  '/runs': <OrderedListOutlined aria-hidden="true" />,
  '/flow-runs': <HistoryOutlined aria-hidden="true" />,
  '/browser-events': <BellOutlined aria-hidden="true" />,
  '/books': <BookOutlined aria-hidden="true" />,
  '/flows': <PartitionOutlined aria-hidden="true" />,
  '/schedules': <CalendarOutlined aria-hidden="true" />,
  '/scripts': <CodeOutlined aria-hidden="true" />,
  '/schemas': <FileProtectOutlined aria-hidden="true" />,
  '/schema-records': <DatabaseOutlined aria-hidden="true" />,
  '/database': <ConsoleSqlOutlined aria-hidden="true" />,
  '/llm': <ApiOutlined aria-hidden="true" />,
  '/api-access': <KeyOutlined aria-hidden="true" />,
  '/settings': <SettingOutlined aria-hidden="true" />,
};

const menuItems = NAV_GROUPS.map((group) => ({
  type: "group" as const,
  label: group.label,
  children: group.children.map((item) => ({ key: item.key, icon: NAV_ICONS[item.key], label: item.label })),
}));

const destinations = NAV_DESTINATIONS.map((item) => ({ ...item, icon: NAV_ICONS[item.key] }));
const expandedMenuItems = menuItems.map(group => ({
  ...group,
  children: group.children.map(item => {
    const description = NAV_DESTINATIONS.find(destination => destination.key === item.key)?.description;
    return { ...item, label: <span className="console-nav-label"><span>{item.label}</span><small aria-hidden="true">{description}</small></span> };
  }),
}));

export function App() {
  return <UnsavedChangesProvider><AppContent /></UnsavedChangesProvider>;
}

function NotFound() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div className="page-fill console-not-found">
      <EmptyState
        title="页面不存在"
        description={<><code>{location.pathname}</code> 不在控制台的路由里，链接可能已过期或写错了。</>}
        action={<Button type="primary" onClick={() => navigate('/')}>回到仪表盘</Button>}
      />
    </div>
  );
}

function AppContent() {
  const [navigationCollapsed, setNavigationCollapsed] = useState(false);
  const [editorCollapsed, setEditorCollapsed] = useState(true);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const navigationTrigger = useRef<HTMLButtonElement>(null);
  const screens = Grid.useBreakpoint();
  const compact = screens.md === false;
  const navigate = useNavigate();
  const location = useLocation();
  const isFlowEditor = !!matchPath('/flows/:id', location.pathname);
  const collapsed = isFlowEditor ? editorCollapsed : navigationCollapsed;
  const setCollapsed = isFlowEditor ? setEditorCollapsed : setNavigationCollapsed;
  useEffect(() => {
    if (!isFlowEditor) setEditorCollapsed(true);
  }, [isFlowEditor]);
  const { mode, toggleMode } = useTheme();

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.isComposing) {
        event.preventDefault();
        setCommandOpen(previous => !previous);
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  // One route table decides the sidebar highlight, the breadcrumb and the
  // document title. `/flow-runs` used to be forced onto the `/flows` key, so
  // the trail read 编排 / 流程编排 / 详情 on a page that is neither.
  const route = resolveRoute(location.pathname);
  const selectedKey = route.itemPath;

  useEffect(() => {
    document.title = `${route.title} · RPA Console`;
  }, [route.title]);

  function navigateTo(key: string) {
    navigate(key);
    setMobileNavigationOpen(false);
  }

  return (
    <Layout className="console-layout console-redesigned">
      <Sider
        className="console-sidebar"
        collapsible
        collapsed={collapsed}
        width={224}
        collapsedWidth={52}
        onCollapse={setCollapsed}
        trigger={
          <button className="console-sidebar-collapse" type="button" aria-label={collapsed ? '展开导航' : '收起导航'} aria-expanded={!collapsed}>
            {collapsed ? <MenuUnfoldOutlined /> : <><MenuFoldOutlined /><span>收起导航</span></>}
          </button>
        }
        theme="light"
        style={{
          display: compact ? 'none' : undefined,
          overflow: 'hidden',
        }}
      >
        <div className="console-brand">
          <span className="console-brand-symbol">
            <Logo size={collapsed ? 22 : 26} />
          </span>
          {!collapsed && (
            <div className="console-brand-copy">
              <Typography.Text strong className="console-brand-name" ellipsis={{ tooltip: 'RPA Console' }}>RPA Console</Typography.Text>
              <span>自动化工作空间</span>
            </div>
          )}
          <BorderBeam />
        </div>
        <Menu
          mode="inline"
          selectedKeys={[selectedKey]}
          // Collapsed to icons there is no room for group headings, and antd
          // renders them anyway — as cramped text between the icons. Flatten.
          items={collapsed ? menuItems.flatMap((group) => group.children) : expandedMenuItems}
          onClick={({ key }) => navigateTo(key)}
        />
      </Sider>
      <Layout className="console-main">
        <header className="console-toolbar">
          <div className="console-toolbar-context">
            <Tooltip title={compact ? '打开导航' : collapsed ? '展开导航' : '收起导航'}>
              <Button
                ref={navigationTrigger}
                type="text"
                icon={compact || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                aria-label={compact ? '打开导航' : collapsed ? '展开导航' : '收起导航'}
                aria-expanded={compact ? mobileNavigationOpen : !collapsed}
                onClick={() => compact ? setMobileNavigationOpen(true) : setCollapsed(!collapsed)}
              />
            </Tooltip>
            <ConsoleBreadcrumb crumbs={route.crumbs} />
          </div>
          <div className="console-toolbar-actions">
            <button type="button" className="console-command-trigger" aria-label="搜索工作区" aria-keyshortcuts="Control+k Meta+k" onClick={() => setCommandOpen(true)}><SearchOutlined aria-hidden="true" /><span>前往工作区</span><kbd>⌘ / Ctrl K</kbd></button>
            <DownloadCenter />
            <ConsoleRefreshButton />
            <Tooltip title={mode === 'dark' ? '切换到日间模式' : '切换到夜间模式'}>
              <Button type="text" icon={mode === 'dark' ? <SunOutlined /> : <MoonOutlined />} onClick={toggleMode} aria-label={mode === 'dark' ? '切换到日间模式' : '切换到夜间模式'} />
            </Tooltip>
          </div>
        </header>
        <Content
          // Dashboard, Studio and the LLM gateway provide their own full-bleed
          // layout, so they get the content area edge-to-edge instead of the
          // usual padded container.
          className={
            selectedKey === "/"
              ? "console-content console-content--dashboard"
              : selectedKey === "/database" || selectedKey === "/llm" || location.pathname.startsWith("/flows/")
                ? "console-content console-content--flush"
                : "console-content"
          }
        >
          <Suspense fallback={<div className="console-page-loading" role="status"><Spin /><span>正在加载页面…</span></div>}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/books" element={<Books />} />
            <Route path="/books/:id" element={<BookDetail />} />
            <Route path="/runs" element={<Runs />} />
            <Route path="/runs/:id" element={<RunDetail />} />
            <Route path="/schedules" element={<Schedules />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/flows" element={<Flows />} />
            <Route path="/flows/:id" element={<FlowEditor />} />
            <Route path="/scripts" element={<Scripts />} />
            <Route path="/scripts/new" element={<ScriptWorkbench />} />
            <Route path="/scripts/:id" element={<ScriptWorkbench />} />
            <Route path="/flow-runs" element={<FlowRuns />} />
            <Route path="/flow-runs/:id" element={<FlowRunDetail />} />
            <Route path="/schemas" element={<Schemas />} />
            <Route path="/schema-records" element={<SchemaRecords />} />
            <Route path="/browser-events" element={<BrowserEvents />} />
            <Route path="/llm" element={<Llm />} />
            <Route path="/api-access" element={<ApiAccess />} />
            <Route path="/database" element={<Database />} />
            {/* 未知路由以前渲染一片空白：面包屑写着路径，正文什么都没有。
                给一个明确的落点，而不是让人怀疑页面没加载完。 */}
            <Route path="*" element={<NotFound />} />
          </Routes>
          </Suspense>
        </Content>
      </Layout>
      <Drawer
        title={<span className="console-mobile-brand"><Logo size={22} />RPA Console</span>}
        placement="left"
        width={280}
        open={compact && mobileNavigationOpen}
        onClose={() => setMobileNavigationOpen(false)}
        afterOpenChange={(open) => { if (!open) navigationTrigger.current?.focus(); }}
        className="console-navigation-drawer"
      >
        <Menu mode="inline" items={menuItems} selectedKeys={[selectedKey]} onClick={({ key }) => navigateTo(key)} />
      </Drawer>
      <ConsoleCommandMenu open={commandOpen} onClose={() => setCommandOpen(false)} destinations={destinations} onNavigate={navigateTo} />
    </Layout>
  );
}
