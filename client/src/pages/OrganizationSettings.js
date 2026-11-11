import React, { useEffect, useRef, useState } from 'react';
import { Building2, ImagePlus, Save, Trash2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { FormError, FormField, inputClass, isEmail } from '../components/auth/AuthShell';
import HospitalLogo from '../components/HospitalLogo';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../hooks/use-toast';
import { organizationAPI } from '../services/api';

const FIELDS = ['name', 'shortName', 'institutionType', 'department', 'country', 'state', 'city', 'address', 'contactEmail', 'contactPhone'];

function toForm(org) {
  const form = {};
  FIELDS.forEach((f) => { form[f] = (org && org[f]) || ''; });
  form.dashboardTitle = (org && org.settings && org.settings.dashboardTitle) || 'Internship Scheduler';
  return form;
}

export default function OrganizationSettings() {
  const { organization, can, refresh } = useAuth();
  const { toast } = useToast();
  const editable = can('organization:manage');
  const [form, setForm] = useState(() => toForm(organization));
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);
  const fileInput = useRef(null);

  useEffect(() => {
    setForm(toForm(organization));
  }, [organization]);

  const set = (field) => (e) => setForm((prev) => ({ ...prev, [field]: e.target.value }));

  const save = async (event) => {
    event.preventDefault();
    if (saving) return;
    const found = {};
    ['name', 'shortName', 'country', 'state', 'city'].forEach((f) => { if (!form[f].trim()) found[f] = 'Required'; });
    if (!isEmail(form.contactEmail)) found.contactEmail = 'Enter a valid email';
    setErrors(found);
    setError('');
    if (Object.keys(found).length) return;

    setSaving(true);
    try {
      const { dashboardTitle, ...details } = form;
      await organizationAPI.update({ ...details, settings: { dashboardTitle } });
      await refresh();
      toast({ title: 'Saved', description: 'Hospital details updated.' });
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setError(err.message || 'Could not save changes.');
    } finally {
      setSaving(false);
    }
  };

  const uploadLogo = async (file) => {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 512 * 1024) {
      toast({ title: 'Logo not accepted', description: 'Use a PNG, JPEG or WebP image up to 512 KB.', variant: 'destructive' });
      return;
    }
    setLogoBusy(true);
    try {
      await organizationAPI.uploadLogo(file);
      await refresh();
      toast({ title: 'Logo updated' });
    } catch (err) {
      toast({ title: 'Upload failed', description: err.message, variant: 'destructive' });
    } finally {
      setLogoBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const removeLogo = async () => {
    setLogoBusy(true);
    try {
      await organizationAPI.removeLogo();
      await refresh();
    } catch (err) {
      toast({ title: 'Could not remove logo', description: err.message, variant: 'destructive' });
    } finally {
      setLogoBusy(false);
    }
  };

  if (!organization) return null;

  const field = (id, label, opts = {}) => (
    <FormField id={id} label={label} error={errors[id]} required={opts.required} hint={opts.hint}>
      <input
        id={id}
        type={opts.type || 'text'}
        className={`${inputClass(Boolean(errors[id]))} ${editable ? '' : 'bg-gray-50'}`}
        value={form[id]}
        onChange={set(id)}
        readOnly={!editable}
      />
    </FormField>
  );

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl flex-col px-4 sm:px-6">
      <div className="flex-shrink-0 pb-6">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900 sm:text-3xl"><Building2 className="h-7 w-7" /> Hospital details</h1>
        <p className="text-sm text-gray-600">Workspace identity and branding shown to everyone in {organization.shortName}.</p>
      </div>

      <div className="flex-1 min-h-0 space-y-6 overflow-y-auto pb-10">
        <Card className="border-0 bg-white/70 shadow-sm backdrop-blur">
          <CardHeader>
            <CardTitle>Logo</CardTitle>
            <CardDescription>Shown in the sidebar, dashboard and invitation pages. SPIN branding is used when no logo is set.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-4">
            <HospitalLogo organization={organization} className="h-16 w-16" />
            {editable && (
              <div className="flex flex-wrap gap-2">
                <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => uploadLogo(e.target.files && e.target.files[0])} />
                <Button variant="outline" disabled={logoBusy} onClick={() => fileInput.current && fileInput.current.click()}>
                  <ImagePlus className="mr-2 h-4 w-4" /> {organization.logoUrl ? 'Replace logo' : 'Upload logo'}
                </Button>
                {organization.logoUrl && (
                  <Button variant="ghost" disabled={logoBusy} onClick={removeLogo}>
                    <Trash2 className="mr-2 h-4 w-4" /> Remove
                  </Button>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-0 bg-white/70 shadow-sm backdrop-blur">
          <CardHeader>
            <CardTitle>Institution</CardTitle>
            <CardDescription>
              Workspace address: <code className="rounded bg-gray-100 px-1">{organization.slug}</code>
              {!editable && ' · Only the workspace owner can change these details.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={save} className="space-y-4" noValidate>
              <FormError message={error} />
              {field('name', 'Official name', { required: true })}
              <div className="grid gap-4 sm:grid-cols-2">
                {field('shortName', 'Short / workspace name', { required: true })}
                {field('dashboardTitle', 'Dashboard title', { hint: 'Heading on the dashboard, e.g. "Internship Scheduler".' })}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                {field('institutionType', 'Institution type')}
                {field('department', 'Department')}
              </div>
              <div className="grid gap-4 sm:grid-cols-3">
                {field('country', 'Country', { required: true })}
                {field('state', 'State / region', { required: true })}
                {field('city', 'City', { required: true })}
              </div>
              {field('address', 'Address')}
              <div className="grid gap-4 sm:grid-cols-2">
                {field('contactEmail', 'Administrative email', { required: true, type: 'email' })}
                {field('contactPhone', 'Contact phone', { type: 'tel' })}
              </div>
              {editable && (
                <div className="flex justify-end">
                  <Button type="submit" variant="hospital" disabled={saving}>
                    <Save className="mr-2 h-4 w-4" /> {saving ? 'Saving…' : 'Save changes'}
                  </Button>
                </div>
              )}
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
