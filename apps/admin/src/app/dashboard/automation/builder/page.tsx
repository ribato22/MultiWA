'use client';

import dynamic from 'next/dynamic';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  Wrench,
  Loader2,
  CheckCircle2,
  FileText,
  AlertCircle,
} from 'lucide-react';
import { api, Profile } from '@/lib/api';
import { flowToRules, saveFlowRules } from '@/lib/flow-rules';
import { DesktopOnlyGuard } from '@/components/ui/desktop-only-guard';

// Dynamic import to avoid SSR issues with reactflow
const FlowBuilder = dynamic(
  () => import('@/components/automation/FlowBuilder'),
  { ssr: false, loading: () => (
    <div className="flex items-center justify-center h-[70vh]">
      <div className="text-center">
        <Loader2 className="w-10 h-10 text-primary mw-spin mx-auto mb-4" aria-hidden="true" />
        <p className="text-muted-foreground">Loading Flow Builder...</p>
      </div>
    </div>
  )}
);

// The rule ids a flow saved, for each number: { [profileId]: { [rule key]: automation id } }.
const SAVED_RULES = 'multiwa-flow-rules';

function savedRules(): Record<string, Record<string, string>> {
  try {
    return JSON.parse(localStorage.getItem(SAVED_RULES) || '{}') || {};
  } catch {
    return {};
  }
}

export default function AutomationBuilderPage() {
  const router = useRouter();
  const [, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'draft' | 'saved' | 'error'>('idle');
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedProfile, setSelectedProfile] = useState<string>('');

  useEffect(() => {
    api.getProfiles().then(res => {
      if (res.data && res.data.length > 0) {
        setProfiles(res.data);
        setSelectedProfile(res.data[0].id);
      }
    });
  }, []);

  const handleSave = async (nodes: any[], edges: any[]) => {
    setSaving(true);
    setSaveStatus('idle');
    try {
      // 1. Always save visual layout to localStorage as draft
      const flowData = {
        nodes: nodes.map(n => ({
          id: n.id, type: n.type, position: n.position, data: n.data,
        })),
        edges: edges.map(e => ({
          id: e.id, source: e.source, target: e.target,
          sourceHandle: e.sourceHandle, targetHandle: e.targetHandle,
        })),
      };
      localStorage.setItem('multiwa-flow-draft', JSON.stringify(flowData));

      // 2. Convert flow to automation rules and save via API
      if (!selectedProfile) {
        setSaveStatus('draft');
        setTimeout(() => setSaveStatus('idle'), 3000);
        return;
      }

      // Saving again updates the rules the flow saved before, instead of adding copies of them.
      const rules = flowToRules(nodes, edges, selectedProfile);
      const all = savedRules();
      const { ids, failed } = await saveFlowRules(api, rules, all[selectedProfile] || {});
      localStorage.setItem(SAVED_RULES, JSON.stringify({ ...all, [selectedProfile]: ids }));

      const status = failed ? 'error' : rules.length ? 'saved' : 'draft';
      setSaveStatus(status);
      setTimeout(() => setSaveStatus('idle'), status === 'draft' ? 3000 : 4000);
    } catch (error) {
      console.error('Failed to save flow:', error);
      setSaveStatus('error');
      setTimeout(() => setSaveStatus('idle'), 4000);
    } finally {
      setSaving(false);
    }
  };

  // Load saved draft
  const loadDraft = () => {
    try {
      const draft = localStorage.getItem('multiwa-flow-draft');
      if (draft) return JSON.parse(draft);
    } catch {}
    return null;
  };

  const draft = loadDraft();

  // The screen below the header, less the page's padding: the header grows while a call's bar takes a row of its own,
  // and the canvas shrinks with it, so all of it stays on the screen.
  return (
    <div className="h-[calc(100vh-var(--header-height,77px)-48px)] flex flex-col">
      {/* Header */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between px-6 py-4 border-b border-border bg-card">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => router.push('/dashboard/automation')}
            aria-label="Back to automation list"
            className="p-2 rounded-lg hover:bg-secondary/60 text-muted-foreground hover:text-foreground transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary/50"
          >
            <ArrowLeft className="w-5 h-5" aria-hidden="true" />
          </button>
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
              <Wrench className="w-5 h-5 text-primary" aria-hidden="true" />
              Visual Flow Builder
            </h1>
            <p className="text-sm text-muted-foreground">
              Design automation flows with drag-and-drop
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Profile selector */}
          {profiles.length > 0 && (
            <select
              value={selectedProfile}
              onChange={(e) => setSelectedProfile(e.target.value)}
              className="text-sm border border-border rounded-lg px-3 py-1.5 bg-card text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
              aria-label="Profile"
            >
              {profiles.map(p => (
                <option key={p.id} value={p.id}>
                  {p.displayName || p.id}
                </option>
              ))}
            </select>
          )}

          {/* Save status indicator */}
          {saveStatus === 'saved' && (
            <span
              role="status"
              aria-live="polite"
              className="text-sm text-primary inline-flex items-center gap-1.5"
            >
              <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
              Saved to API
            </span>
          )}
          {saveStatus === 'draft' && (
            <span
              role="status"
              aria-live="polite"
              className="text-sm text-amber-300 inline-flex items-center gap-1.5"
            >
              <FileText className="w-4 h-4" aria-hidden="true" />
              Draft saved. A trigger saves a rule once an action follows it.
            </span>
          )}
          {saveStatus === 'error' && (
            <span
              role="status"
              aria-live="assertive"
              className="text-sm text-destructive inline-flex items-center gap-1.5"
            >
              <AlertCircle className="w-4 h-4" aria-hidden="true" />
              Save failed
            </span>
          )}

          <div className="flex items-center gap-2 text-xs text-muted-foreground bg-secondary/40 border border-border/60 px-3 py-1.5 rounded-lg">
            <span className="w-2.5 h-2.5 rounded-full bg-primary" aria-hidden="true" /> Trigger
            <span className="w-2.5 h-2.5 rounded-full bg-amber-400 ml-2" aria-hidden="true" /> Condition
            <span className="w-2.5 h-2.5 rounded-full bg-indigo-400 ml-2" aria-hidden="true" /> Action
            <span className="w-2.5 h-2.5 rounded-full bg-slate-400 ml-2" aria-hidden="true" /> Delay
          </div>
        </div>
      </div>

      {/* Flow Builder */}
      <div className="flex-1 relative" style={{ minHeight: '500px' }}>
        <DesktopOnlyGuard
          pageName="Visual Flow Builder"
          reason="Drag-and-drop canvas needs a larger screen for comfortable use."
          minWidth="md"
        >
          <FlowBuilder
            initialNodes={draft?.nodes}
            initialEdges={draft?.edges}
            onSave={handleSave}
          />
        </DesktopOnlyGuard>
      </div>
    </div>
  );
}