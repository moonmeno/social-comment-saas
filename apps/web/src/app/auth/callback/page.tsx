'use client';

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

const LoadingView = () => (
  <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100">
    <div className="text-center">
      <div className="w-16 h-16 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto mb-4" />
      <p className="text-lg text-gray-700 font-medium">로그인 처리 중…</p>
      <p className="text-sm text-gray-500 mt-2">잠시만 기다려주세요</p>
    </div>
  </div>
);

function CallbackHandler() {
  const router = useRouter();
  const searchParams = useSearchParams();

  useEffect(() => {
    const token = searchParams.get('token');
    const provider = searchParams.get('provider');
    const error = searchParams.get('error');

    console.log('[WEB] Auth callback:', { token: !!token, provider, error });

    if (error) {
      console.error('[WEB] Auth error:', error);
      alert(`로그인에 실패했습니다: ${error}`);
      router.push('/login');
      return;
    }

    if (token) {
      localStorage.setItem('token', token);
      console.log('[WEB] Login successful, provider:', provider);

      if (provider === 'google') {
        router.push('/dashboard/youtube');
      } else if (provider === 'meta') {
        router.push('/dashboard/instagram');
      } else {
        router.push('/dashboard');
      }
    } else {
      console.error('[WEB] No token received');
      router.push('/login');
    }
  }, [router, searchParams]);

  return <LoadingView />;
}

export default function AuthCallbackPage() {
  return (
    <Suspense fallback={<LoadingView />}>
      <CallbackHandler />
    </Suspense>
  );
}
