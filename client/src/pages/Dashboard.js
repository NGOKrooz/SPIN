import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { 
  Users, 
  Building2, 
  AlertTriangle
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { api } from '../services/api';
import RecentUpdates from '../components/RecentUpdates';
import MovementQueueBoard from '../components/MovementQueueBoard';
import HospitalLogo from '../components/HospitalLogo';
import { useAuth } from '../contexts/AuthContext';

export default function Dashboard() {
  const { organization } = useAuth();
  const { data: interns, isLoading: internsLoading } = useQuery({
    queryKey: ['interns'],
    queryFn: () => api.getInterns(),
  });

  const { data: units, isLoading: unitsLoading } = useQuery({
    queryKey: ['units'],
    queryFn: () => api.getUnits(),
  });

  const todayLabel = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  if (internsLoading || unitsLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
      </div>
    );
  }

  const activeInterns = interns?.filter(intern => intern.currentUnit) || [];
  const unassignedInterns = interns?.filter(intern => !intern.currentUnit) || [];

  const criticalUnits = units?.filter(unit => unit?.status === 'critical') || [];
  const warningUnits = units?.filter(unit => unit?.status === 'warning') || [];

  const stats = [
    {
      title: 'Total Interns',
      value: interns?.length || 0,
      description: `${activeInterns.length} assigned, ${unassignedInterns.length} unassigned`,
      icon: Users,
      color: 'text-blue-600',
      bgColor: 'bg-blue-100',
    },
    {
      title: 'Active Units',
      value: units?.length || 0,
      description: 'Available units',
      icon: Building2,
      color: 'text-green-600',
      bgColor: 'bg-green-100',
    },
  ];

  return (
    <div className="mx-auto flex h-full w-full max-w-[1200px] flex-col px-4 sm:px-6 lg:px-8">
      {/* Static header: branding, page title/date, stats - never scrolls */}
      <div className="flex-shrink-0 space-y-6 pb-6">
      {/* Header */}
      <div className="space-y-4">
        <div className="rounded-2xl border border-gray-200 bg-white/70 p-5 shadow-sm backdrop-blur sm:p-6">
          <div className="flex items-center gap-4">
            <HospitalLogo organization={organization} className="h-14 w-14 flex-shrink-0" />
            <div className="min-w-0 space-y-1">
              <h1 className="text-2xl font-bold tracking-tight text-gray-900 sm:text-3xl">
                {(organization && organization.settings && organization.settings.dashboardTitle) || 'Internship Scheduler'}
              </h1>
              <h2 className="text-base font-semibold text-gray-700 sm:text-lg">{organization && organization.shortName}</h2>
              {organization && organization.department && (
                <p className="text-sm text-gray-500 sm:text-base">{organization.department}</p>
              )}
            </div>
          </div>
        </div>

        <div>
          <h3 className="text-2xl font-bold text-gray-900 sm:text-3xl">Dashboard</h3>
          <p className="text-sm text-gray-600 sm:text-base">{todayLabel}</p>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 gap-4 sm:gap-6 md:grid-cols-2 xl:grid-cols-4">
        {stats.map((stat) => (
          <Card key={stat.title} className="border-0 shadow-sm bg-white/70 backdrop-blur">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-gray-600">
                {stat.title}
              </CardTitle>
              <div className={`rounded-lg p-2 ${stat.bgColor} shadow-inner`}>
                <stat.icon className={`h-4 w-4 ${stat.color}`} />
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-gray-900">{stat.value}</div>
              <p className="text-xs text-gray-500">{stat.description}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      </div>

      {/* Movement Queue, Recent Updates, Coverage Alerts - the ONLY region that scrolls */}
      <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="space-y-6 pb-6">
        <MovementQueueBoard />

        <RecentUpdates />

        <Card className="border-0 shadow-sm bg-white/70 backdrop-blur">
          <CardHeader>
            <CardTitle className="flex items-center space-x-2">
              <AlertTriangle className="h-5 w-5" />
              <span>Coverage Alerts</span>
            </CardTitle>
            <CardDescription>
              Units requiring immediate attention
            </CardDescription>
          </CardHeader>
          <CardContent>
            {criticalUnits.length === 0 && warningUnits.length === 0 ? (
              <div className="text-center py-4">
                <div className="text-green-600 text-sm">All units have adequate coverage</div>
              </div>
            ) : (
              <div className="space-y-2">
                {criticalUnits.map((unit) => (
                  <div key={unit.id} className="flex items-center justify-between p-3 bg-red-50 rounded-lg">
                    <div className="flex-1 min-w-0">
                      <span className="text-sm font-medium text-red-800 break-words">{unit.name}</span>
                      <div className="text-xs text-red-600 mt-1 break-words">
                        {unit.reason} • Batch A: {unit.byBatch.A}, Batch B: {unit.byBatch.B}
                      </div>
                    </div>
                    <span className="text-xs bg-red-200 text-red-800 px-2 py-1 rounded ml-2">Critical</span>
                  </div>
                ))}
                {warningUnits.map((unit) => (
                  <div key={unit.id} className="flex items-center justify-between p-3 bg-yellow-50 rounded-lg">
                    <div className="flex-1 min-w-0">
                      <span className="text-sm font-medium text-yellow-800 break-words">{unit.name}</span>
                      <div className="text-xs text-yellow-600 mt-1 break-words">
                        {unit.reason} • Batch A: {unit.byBatch.A}, Batch B: {unit.byBatch.B}
                      </div>
                    </div>
                    <span className="text-xs bg-yellow-200 text-yellow-800 px-2 py-1 rounded ml-2">Warning</span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      </div>
    </div>
  );
}
