import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  BarChart3,
  Box,
  CheckCircle2,
  ClipboardList,
  Database,
  Package,
  PlayCircle,
  Plus,
  RefreshCw,
  Sparkles,
  UserPlus,
  Users,
} from 'lucide-react';
import Layout from '../components/Layout';
import UpcomingSessions from '../components/UpcomingSessions';
import { PageHeader, StatCard, SectionCard, EmptyState } from '../components/ui';
import api from '../services/api';
import { readLastSession, forgetLastSession } from '../utils/lastSession';

const RELEASE_NOTES = [
  {
    ver: 'v2.7 — May 15',
    items: [
      'Duplicate session / cabinets carry structure more reliably.',
      'System Registry import is file upload only; simpler modals.',
      'CIOC charms / I/O errors: two-stage charm picker restored.',
      'First-time cloud download for empty databases.',
    ],
  },
  {
    ver: 'v2.6 — May 7',
    items: [
      'Sidebar navigation (switch to top nav in Settings).',
      'Profile & settings page.',
      'Dark navy visual refresh for long PM work.',
      'Custom workstations and No Card I/O entry improvements.',
    ],
  },
  {
    ver: 'v2.5 — May 6',
    items: [
      'Empty-controller I/O diagnostics guidance.',
      'No Card manual entry flow clarified.',
      'Import no longer overwrites customer name/alias.',
    ],
  },
];

function greeting(date = new Date()) {
  const h = date.getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function shortDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function customerLabel(s) {
  return s.customer_alias || s.customer_name || '';
}

function Progress({ done, total }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex min-w-[7rem] items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/10">
        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${pct}%` }} />
      </div>
      <span className="w-12 text-right text-xs tabular-nums text-gray-400">{done}/{total}</span>
    </div>
  );
}

export default function Dashboard() {
  const [stats, setStats] = useState({
    total_customers: 0,
    total_sessions: 0,
    completed_sessions: 0,
    total_cabinets: 0,
  });
  const [openDispatches, setOpenDispatches] = useState(0);
  const [sessions, setSessions] = useState([]);
  const [resume, setResume] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadDashboardData();
  }, []);

  const loadDashboardData = async () => {
    try {
      const [statsData, summary, sessionList] = await Promise.all([
        api.getDashboardStats(),
        fetch('/api/dell-dispatches/status-summary', { credentials: 'include' })
          .then((r) => (r.ok ? r.json() : { open_count: 0 }))
          .catch(() => ({ open_count: 0 })),
        api.getSessions().catch(() => []),
      ]);
      setStats(statsData);
      setOpenDispatches(summary.open_count || 0);
      const list = Array.isArray(sessionList) ? sessionList : [];
      setSessions(list);
      const last = readLastSession();
      const lastLive = last && list.find((s) => s.id === last.id && (s.status || 'active') === 'active');
      if (lastLive) setResume(lastLive);
      else if (last) forgetLastSession(last.id);
    } catch (error) {
      console.error('Error loading dashboard:', error);
    } finally {
      setLoading(false);
    }
  };

  const makeActive = async (session) => {
    const result = await api.activateSession(session.id).catch(() => null);
    if (result?.success) await loadDashboardData();
  };

  if (loading) {
    return (
      <Layout>
        <div className="flex h-64 items-center justify-center">
          <div className="spinner h-12 w-12" />
        </div>
      </Layout>
    );
  }

  const active = sessions.filter((s) => (s.status || 'active') === 'active' && s.session_type !== 'ii');
  const scheduled = sessions.filter((s) => s.status === 'scheduled');
  const recentCompleted = sessions
    .filter((s) => s.status === 'completed')
    .sort((a, b) => String(b.completed_at || b.created_at).localeCompare(String(a.completed_at || a.created_at)))
    .slice(0, 6);
  const today = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const summaryLine = [
    active.length ? `${active.length} PM${active.length === 1 ? '' : 's'} in progress` : 'No PMs in progress',
    scheduled.length ? `${scheduled.length} scheduled` : null,
    openDispatches ? `${openDispatches} open Dell part${openDispatches === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <Layout>
      <PageHeader
        eyebrow={today}
        title={greeting()}
        subtitle={summaryLine}
        actions={(
          <>
            <Link to="/sessions?action=new" className="btn btn-primary">
              <Plus className="h-4 w-4" aria-hidden />
              New PM
            </Link>
            <Link to="/customers" className="btn btn-secondary">
              <UserPlus className="h-4 w-4" aria-hidden />
              Add customer
            </Link>
            <Link to="/sync" className="btn btn-secondary">
              <RefreshCw className="h-4 w-4" aria-hidden />
              Sync
            </Link>
          </>
        )}
      />

      {resume && (
        <Link
          to={`/session/${resume.id}`}
          className="section-card mb-6 flex flex-wrap items-center gap-4 border-blue-500/40 bg-gradient-to-r from-blue-600/15 to-transparent p-5 transition hover:border-blue-400"
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-blue-600/25 text-blue-200">
            <PlayCircle className="h-7 w-7" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <div className="eyebrow !text-blue-300">Continue where you left off</div>
            <div className="truncate text-lg font-semibold text-white">{resume.session_name}</div>
            <div className="truncate text-sm text-gray-400">
              {customerLabel(resume)}
              {resume.cabinet_count ? ` · ${resume.completed_cabinet_count || 0} of ${resume.cabinet_count} cabinets done` : ''}
            </div>
          </div>
          <span className="btn btn-primary min-h-11">
            Continue PM
            <ArrowRight className="h-4 w-4" aria-hidden />
          </span>
        </Link>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard as={Link} to="/customers" icon={Users} label="Customers" value={stats.total_customers} />
        <StatCard as={Link} to="/sessions" icon={ClipboardList} label="PM sessions" value={stats.total_sessions} />
        <StatCard as={Link} to="/sessions?status=completed" icon={CheckCircle2} tone="green" label="Completed" value={stats.completed_sessions} />
        <StatCard as={Link} to="/sessions" icon={Box} label="Cabinets" value={stats.total_cabinets} />
        <StatCard
          as={Link}
          to="/dispatches"
          icon={Package}
          tone={openDispatches ? 'amber' : 'gray'}
          label="Dell parts open"
          value={openDispatches}
          className="col-span-2 lg:col-span-1"
        />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-5">
        <div className="space-y-6 xl:col-span-3">
          <SectionCard
            title="In progress"
            subtitle="Active PMs and how many cabinets are done"
            icon={ClipboardList}
            flush
            action={<Link to="/sessions?status=active" className="text-sm text-blue-400 hover:text-blue-300">All sessions</Link>}
          >
            {active.length === 0 ? (
              <EmptyState
                icon={ClipboardList}
                title="No PMs in progress"
                message="Start one from a customer, or schedule the next visit."
                action={<Link to="/sessions?action=new" className="btn btn-primary btn-sm">New PM</Link>}
              />
            ) : (
              <div>
                {active.slice(0, 8).map((s) => (
                  <Link key={s.id} to={`/session/${s.id}`} className="list-row min-h-14">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-gray-100">{s.session_name}</div>
                      <div className="truncate text-sm text-gray-400">
                        {customerLabel(s)} · started {shortDate(s.created_at)}
                      </div>
                    </div>
                    <Progress done={s.completed_cabinet_count || 0} total={s.cabinet_count || 0} />
                    <ArrowRight className="h-4 w-4 shrink-0 text-gray-500" aria-hidden />
                  </Link>
                ))}
              </div>
            )}
          </SectionCard>

          {scheduled.length > 0 && (
            <UpcomingSessions sessions={scheduled} onMakeActive={makeActive} showCustomer limit={5} title="Next scheduled PMs" />
          )}
        </div>

        <div className="space-y-6 xl:col-span-2">
          <SectionCard title="Recently completed" icon={CheckCircle2} flush>
            {recentCompleted.length === 0 ? (
              <EmptyState title="No completed PMs yet" />
            ) : (
              <div>
                {recentCompleted.map((s) => (
                  <Link key={s.id} to={`/session/${s.id}`} className="list-row">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-gray-100">{s.session_name}</div>
                      <div className="truncate text-xs text-gray-400">{customerLabel(s)}</div>
                    </div>
                    <span className="shrink-0 text-xs text-gray-500">{shortDate(s.completed_at || s.created_at)}</span>
                  </Link>
                ))}
              </div>
            )}
          </SectionCard>

          <SectionCard title="Shortcuts" flush>
            <div className="grid grid-cols-2 gap-2 p-3">
              {[
                { to: '/analytics', Icon: BarChart3, title: 'Analytics' },
                { to: '/csv-tracking', Icon: Database, title: 'System Registry' },
                { to: '/dispatches', Icon: Package, title: 'Dell parts', badge: openDispatches },
                { to: '/sync', Icon: RefreshCw, title: 'Sync data' },
              ].map(({ to, Icon, title, badge }) => (
                <Link
                  key={to}
                  to={to}
                  className="flex min-h-12 items-center gap-2.5 rounded-lg bg-[var(--surface-inset)] px-3 text-sm font-medium text-gray-200 transition-colors hover:bg-[var(--surface-hover)]"
                >
                  <Icon className="h-4 w-4 text-blue-300" aria-hidden />
                  <span className="truncate">{title}</span>
                  {badge > 0 && <span className="badge badge-yellow ml-auto">{badge}</span>}
                </Link>
              ))}
            </div>
          </SectionCard>

          <details className="section-card group">
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2.5 px-5 text-sm font-semibold text-gray-200">
              <Sparkles className="h-[18px] w-[18px] text-blue-300" aria-hidden />
              What&apos;s new
              <span className="ml-auto text-xs font-normal text-gray-500 group-open:hidden">Show</span>
            </summary>
            <div className="max-h-80 space-y-4 overflow-y-auto px-5 pb-5">
              {RELEASE_NOTES.map((block) => (
                <div key={block.ver} className="border-l-2 border-[var(--border-strong)] pl-3">
                  <div className="eyebrow mb-1">{block.ver}</div>
                  <ul className="space-y-1 text-sm text-gray-300">
                    {block.items.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          </details>
        </div>
      </div>
    </Layout>
  );
}
