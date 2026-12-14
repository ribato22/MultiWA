// MultiWA Admin - Templates Page
// apps/admin/src/app/dashboard/templates/page.tsx

'use client';

import { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  Plus,
  Search,
  MoreVertical,
  Pencil,
  Copy,
  Trash2,
  CheckCheck,
  Hand,
  PartyPopper,
  Bell,
  MessageCircle,
  Clock3,
  HeartHandshake,
  FileText,
  type LucideIcon,
} from 'lucide-react';
import { api, Profile, Template } from '@/lib/api';
import { canConfigure, currentUser } from '@/lib/current-user';
import { formatTime, formatDate } from '@/lib/datetime';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { QuickRepliesManager } from '@/components/quick-replies';
import { useToast } from '@/hooks/use-toast';

// Template categories
type Category = { value: string; label: string; Icon: LucideIcon; tone: string };
const CATEGORIES: Category[] = [
  { value: 'greeting',     label: 'Greeting',     Icon: Hand,           tone: 'text-amber-400' },
  { value: 'promotion',    label: 'Promotion',    Icon: PartyPopper,    tone: 'text-pink-400' },
  { value: 'notification', label: 'Notification', Icon: Bell,           tone: 'text-sky-400' },
  { value: 'support',      label: 'Support',      Icon: MessageCircle,  tone: 'text-violet-400' },
  { value: 'reminder',     label: 'Reminder',     Icon: Clock3,         tone: 'text-orange-400' },
  { value: 'thankyou',     label: 'Thank You',    Icon: HeartHandshake, tone: 'text-rose-400' },
  { value: 'other',        label: 'Other',        Icon: FileText,       tone: 'text-muted-foreground' },
];

// Variable hints
const VARIABLE_HINTS = [
  { name: '{{name}}', desc: 'Contact name' },
  { name: '{{phone}}', desc: 'Phone number' },
  { name: '{{date}}', desc: 'Current date' },
  { name: '{{time}}', desc: 'Current time' },
];

export default function TemplatesPage() {
  const { toast } = useToast();
  // Templates are configuration: an owner or admin writes them, everyone reads them.
  const [admin] = useState(() => canConfigure(currentUser()?.role));
  // The URL names the tab shown (`?tab=quick-replies`, none for Templates), as on the settings page: a reload or a link
  // opens it, and a click changes the URL in place.
  const tab = useSearchParams().get('tab') === 'quick-replies' ? 'quick-replies' : 'templates';
  const selectTab = (v: string) => window.history.replaceState(null, '', `/dashboard/templates?tab=${v}`);
  const [loading, setLoading] = useState(true);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedProfile, setSelectedProfile] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  
  // Modal state
  const [showModal, setShowModal] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<Template | null>(null);
  const [saving, setSaving] = useState(false);
  
  // Form state
  const [formData, setFormData] = useState({
    name: '',
    category: 'other',
    content: '',
  });

  useEffect(() => {
    loadProfiles();
  }, []);

  const loadProfiles = async () => {
    const res = await api.getProfiles();
    if (res.data) {
      setProfiles(res.data);
      if (res.data.length > 0) {
        // A link names its number (`?profile=`): the chat's, to add its quick replies.
        const wanted = new URLSearchParams(window.location.search).get('profile');
        setSelectedProfile(res.data.find((p) => p.id === wanted)?.id ?? res.data[0].id);
      }
    }
    setLoading(false);
  };

  const loadTemplates = useCallback(async () => {
    setLoading(true);
    const res = await api.getTemplates(selectedProfile);
    if (res.data) {
      setTemplates(res.data);
    }
    setLoading(false);
  }, [selectedProfile]);

  useEffect(() => {
    if (selectedProfile) {
      loadTemplates();
    }
  }, [selectedProfile, loadTemplates]);

  const openCreateModal = () => {
    setEditingTemplate(null);
    setFormData({ name: '', category: 'other', content: '' });
    setShowModal(true);
  };

  const openEditModal = (template: Template) => {
    setEditingTemplate(template);
    setFormData({
      name: template.name,
      category: template.category || 'other',
      content: typeof template.content === 'object' ? template.content.text || '' : template.content,
    });
    setShowModal(true);
  };

  const handleSave = async () => {
    if (!formData.name.trim() || !formData.content.trim()) {
      toast({ title: 'Please fill in all required fields', variant: 'destructive' });
      return;
    }

    setSaving(true);
    try {
      if (editingTemplate) {
        // Update existing template
        const res = await api.updateTemplate(editingTemplate.id, {
          name: formData.name,
          category: formData.category,
          content: { text: formData.content },
        });
        if (res.data) {
          toast({ title: 'Template updated successfully' });
          loadTemplates();
        }
      } else {
        // Create new template
        const res = await api.createTemplate({
          profileId: selectedProfile,
          name: formData.name,
          messageType: 'text',
          content: { text: formData.content },
          category: formData.category,
        });
        if (res.data) {
          toast({ title: 'Template created successfully' });
          loadTemplates();
        }
      }
      setShowModal(false);
    } catch (error) {
      toast({ title: 'Failed to save template', variant: 'destructive' });
    }
    setSaving(false);
  };

  const handleDelete = async (template: Template) => {
    if (!confirm(`Delete template "${template.name}"?`)) return;
    
    const res = await api.deleteTemplate(template.id);
    if (!res.error) {
      toast({ title: 'Template deleted' });
      loadTemplates();
    } else {
      toast({ title: 'Failed to delete template', variant: 'destructive' });
    }
  };

  const handleDuplicate = async (template: Template) => {
    // A profile's template names are unique: the copy takes the first name not in use.
    const taken = new Set(templates.map((t) => t.name));
    let name = `${template.name} (Copy)`;
    for (let n = 2; taken.has(name); n++) name = `${template.name} (Copy ${n})`;
    const res = await api.duplicateTemplate(template.id, name);
    if (res.data) {
      toast({ title: 'Template duplicated' });
      loadTemplates();
    } else {
      toast({ title: 'Could not duplicate the template', description: res.error, variant: 'destructive' });
    }
  };

  const insertVariable = (variable: string) => {
    setFormData(prev => ({
      ...prev,
      content: prev.content + variable,
    }));
  };

  // Filter templates
  const filteredTemplates = templates.filter(t => {
    const matchesSearch = t.name.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesCategory = categoryFilter === 'all' || t.category === categoryFilter;
    return matchesSearch && matchesCategory;
  });

  const numberPicker = (
    <Select value={selectedProfile} onValueChange={setSelectedProfile}>
      <SelectTrigger className="w-full sm:w-48" aria-label="Number">
        <SelectValue placeholder="Select profile" />
      </SelectTrigger>
      <SelectContent>
        {profiles.map(profile => (
          <SelectItem key={profile.id} value={profile.id}>
            {profile.displayName || profile.name || 'Unnamed'}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  // Render loading skeleton
  if (tab === 'templates' && loading && templates.length === 0) {
    return (
      <div className="space-y-6">
        <div>
          <Skeleton className="h-8 w-40 mb-2" />
          <Skeleton className="h-4 w-64" />
        </div>
        <div className="flex gap-4">
          <Skeleton className="h-10 w-48" />
          <Skeleton className="h-10 w-64" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3, 4, 5, 6].map(i => (
            <Skeleton key={i} className="h-48 rounded-xl" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Templates</h1>
          <p className="text-muted-foreground mt-1">Create and manage message templates, and the quick replies agents insert in chats</p>
        </div>
        {admin && tab === 'templates' && (
          <Button onClick={openCreateModal} className="gap-2 cursor-pointer">
            <Plus className="w-4 h-4" aria-hidden="true" />
            Create Template
          </Button>
        )}
      </div>

      <Tabs value={tab} onValueChange={selectTab} className="space-y-6">
        <TabsList className="bg-secondary/30">
          <TabsTrigger value="templates">Templates</TabsTrigger>
          <TabsTrigger value="quick-replies">Quick replies</TabsTrigger>
        </TabsList>

        <TabsContent value="templates" className="space-y-6">
          {/* Filters */}
          <div className="flex flex-col sm:flex-row gap-4">
            {numberPicker}

            <div className="relative flex-1 max-w-md">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                placeholder="Search templates..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="pl-10"
                aria-label="Search templates"
              />
            </div>

            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger className="w-full sm:w-40">
                <SelectValue placeholder="Category" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Categories</SelectItem>
                {CATEGORIES.map(cat => {
                  const Icon = cat.Icon;
                  return (
                    <SelectItem key={cat.value} value={cat.value}>
                      <span className="inline-flex items-center gap-2">
                        <Icon className={`w-3.5 h-3.5 ${cat.tone}`} aria-hidden="true" />
                        {cat.label}
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>

          {/* Stats Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="bg-card rounded-xl border border-border p-4">
              <div className="text-2xl font-bold text-foreground">{templates.length}</div>
              <div className="text-sm text-muted-foreground">Total Templates</div>
            </div>
            <div className="bg-card rounded-xl border border-border p-4">
              <div className="text-2xl font-bold text-foreground">
                {templates.filter(t => t.category === 'greeting').length}
              </div>
              <div className="text-sm text-muted-foreground">Greetings</div>
            </div>
            <div className="bg-card rounded-xl border border-border p-4">
              <div className="text-2xl font-bold text-foreground">
                {templates.filter(t => t.category === 'promotion').length}
              </div>
              <div className="text-sm text-muted-foreground">Promotions</div>
            </div>
            <div className="bg-card rounded-xl border border-border p-4">
              <div className="text-2xl font-bold text-foreground">
                {templates.reduce((sum, t) => sum + (t.usageCount || 0), 0)}
              </div>
              <div className="text-sm text-muted-foreground">Total Uses</div>
            </div>
          </div>

          {/* Templates Grid */}
          {filteredTemplates.length === 0 ? (
            <div className="bg-card rounded-2xl border border-border p-12 text-center">
              <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                <FileText className="w-8 h-8" aria-hidden="true" />
              </div>
              <h3 className="text-lg font-semibold text-foreground mb-2">No Templates Yet</h3>
              <p className="text-muted-foreground mb-6">
                Create message templates to save time and ensure consistency
              </p>
              {admin && (
                <Button onClick={openCreateModal} className="gap-2 cursor-pointer">
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  Create Your First Template
                </Button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredTemplates.map(template => {
                const category = CATEGORIES.find(c => c.value === template.category) || CATEGORIES[6];
                const CategoryIcon = category.Icon;
                const content = typeof template.content === 'object' ? template.content.text || '' : template.content;

                return (
                  <div
                    key={template.id}
                    className="bg-card rounded-xl border border-border p-5 hover:border-primary/40 hover:shadow-lg hover:shadow-primary/5 transition-all duration-200 group focus-within:border-primary/40"
                  >
                    {/* Header */}
                    <div className="flex items-start justify-between mb-3">
                      <Badge variant="secondary" className="text-xs gap-1.5">
                        <CategoryIcon className={`w-3.5 h-3.5 ${category.tone}`} aria-hidden="true" />
                        {category.label}
                      </Badge>
                      {admin && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 w-8 p-0 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
                            aria-label="Template actions"
                          >
                            <MoreVertical className="w-4 h-4" aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onClick={() => openEditModal(template)} className="gap-2 cursor-pointer">
                            <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                            Edit
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => handleDuplicate(template)} className="gap-2 cursor-pointer">
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                            Duplicate
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() => handleDelete(template)}
                            className="gap-2 cursor-pointer text-destructive focus:text-destructive focus:bg-destructive/10"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                      )}
                    </div>

                    {/* Name */}
                    <h3 className="font-semibold text-foreground mb-2 truncate">{template.name}</h3>

                    {/* Preview */}
                    <div className="bg-secondary/30 rounded-lg p-3 mb-4">
                      <p className="text-sm text-muted-foreground line-clamp-3 whitespace-pre-wrap">
                        {content}
                      </p>
                    </div>

                    {/* Variables */}
                    {template.variables && template.variables.length > 0 && (
                      <div className="flex flex-wrap gap-1 mb-3">
                        {template.variables.map((v, i) => (
                          <Badge key={i} variant="outline" className="text-xs font-mono">
                            {`{{${v}}}`}
                          </Badge>
                        ))}
                      </div>
                    )}

                    {/* Footer */}
                    <div className="flex items-center justify-between text-xs text-muted-foreground pt-3 border-t border-border">
                      <span>Used {template.usageCount || 0} times</span>
                      <span>{formatDate(template.createdAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="quick-replies">
          <QuickRepliesManager profileId={selectedProfile} admin={admin} numberPicker={numberPicker} />
        </TabsContent>
      </Tabs>

      {/* Create/Edit Modal */}
      <Dialog open={showModal} onOpenChange={setShowModal}>
        <DialogContent className="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editingTemplate ? 'Edit Template' : 'Create Template'}
            </DialogTitle>
            <DialogDescription>
              {editingTemplate ? 'Update your message template' : 'Create a reusable message template'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            {/* Name */}
            <div className="space-y-2">
              <label htmlFor="template-name" className="text-sm font-medium text-foreground">
                Template Name <span className="text-destructive" aria-label="required">*</span>
              </label>
              <Input
                id="template-name"
                placeholder="e.g., Welcome Message"
                value={formData.name}
                onChange={e => setFormData(prev => ({ ...prev, name: e.target.value }))}
              />
            </div>

            {/* Category */}
            <div className="space-y-2">
              <label htmlFor="template-category" className="text-sm font-medium text-foreground">Category</label>
              <Select
                value={formData.category}
                onValueChange={v => setFormData(prev => ({ ...prev, category: v }))}
              >
                <SelectTrigger id="template-category">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CATEGORIES.map(cat => {
                    const Icon = cat.Icon;
                    return (
                      <SelectItem key={cat.value} value={cat.value}>
                        <span className="inline-flex items-center gap-2">
                          <Icon className={`w-3.5 h-3.5 ${cat.tone}`} aria-hidden="true" />
                          {cat.label}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            {/* Content */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label htmlFor="template-content" className="text-sm font-medium text-foreground">
                  Message Content <span className="text-destructive" aria-label="required">*</span>
                </label>
                <span className="text-xs text-muted-foreground">
                  {formData.content.length} characters
                </span>
              </div>
              <Textarea
                id="template-content"
                placeholder="Type your message here...&#10;&#10;Use {{name}} for personalization"
                value={formData.content}
                onChange={e => setFormData(prev => ({ ...prev, content: e.target.value }))}
                rows={6}
                className="font-mono text-sm"
              />
            </div>

            {/* Variable Hints */}
            <div className="space-y-2">
              <label className="text-sm font-medium text-foreground">Quick Variables</label>
              <div className="flex flex-wrap gap-2">
                {VARIABLE_HINTS.map(v => (
                  <Button
                    key={v.name}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => insertVariable(v.name)}
                    className="text-xs font-mono"
                  >
                    {v.name}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                Click to insert variables that will be replaced with actual values
              </p>
            </div>

            {/* Preview */}
            {formData.content && (
              <div className="space-y-2">
                <span className="text-sm font-medium text-foreground">Preview</span>
                <div className="bg-[rgb(34_197_94_/_0.18)] border border-primary/20 rounded-lg p-4 max-w-[80%] ml-auto">
                  <p className="text-sm whitespace-pre-wrap text-foreground">
                    {formData.content
                      .replace(/\{\{name\}\}/g, 'John')
                      .replace(/\{\{phone\}\}/g, '+62812345678')
                      .replace(/\{\{date\}\}/g, formatDate(new Date()))
                      .replace(/\{\{time\}\}/g, formatTime(new Date()))}
                  </p>
                  <div className="flex items-center justify-end gap-1 mt-1">
                    <span className="text-[10px] text-muted-foreground tabular-nums">
                      {formatTime(new Date())}
                    </span>
                    <CheckCheck className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" aria-label="Read" />
                  </div>
                </div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowModal(false)} className="cursor-pointer">
              Cancel
            </Button>
            <Button
              onClick={handleSave}
              disabled={saving}
              className="cursor-pointer"
            >
              {saving ? 'Saving...' : editingTemplate ? 'Update Template' : 'Create Template'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}