import { Suspense, lazy } from 'react';

const TargetRoutes =
  import.meta.env.VITE_TARGET === 'mobile'
    ? lazy(() => import('./mobile/routes'))
    : lazy(() => import('./web/routes'));

export function App() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
          正在加载页面…
        </div>
      }
    >
      <TargetRoutes />
    </Suspense>
  );
}

export default App;
