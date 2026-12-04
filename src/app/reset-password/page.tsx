import Link from 'next/link';
import { redirect } from 'next/navigation';
import { resetPassword } from '@/actions/auth';
import { PageShell } from '@/components/layout';
import { Card } from '@/components/layout';
import { Button } from '@/components/layout';
import { Input } from '@/components/layout';

export const metadata = {
  title: 'Choose a New Password - TaskFlow',
  description: 'Set a new password for your account',
};

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const { token, error } = await searchParams;

  const resetAction = async (formData: FormData) => {
    'use server';

    const result = await resetPassword(undefined, formData);

    if (!result.success) {
      const message = result.error ?? 'Could not reset your password';
      const tokenValue = String(formData.get('token') ?? '');
      redirect(
        `/reset-password?token=${encodeURIComponent(tokenValue)}&error=${encodeURIComponent(message)}`
      );
    }

    redirect('/login');
  };

  return (
    <PageShell fullWidth className="flex items-center justify-center min-h-screen py-space-2xl">
      <Card variant="elevated" padding="lg" className="w-full max-w-md">
        <div className="text-center mb-space-lg">
          <Link href="/" className="inline-flex items-center gap-space-sm mb-space-md" data-path="find-tasks">
            <img alt="TaskFlow Logo" className="h-8 w-auto object-contain" src="/taskflow-logo.svg" />
            <span className="font-headline-sm text-headline-sm text-on-surface tracking-tight font-bold">TaskFlow</span>
          </Link>
          <h1 className="font-headline-xl text-headline-xl text-on-surface font-extrabold">Choose a new password</h1>
          <p className="font-body-md text-body-md text-on-surface-variant mt-space-xs">
            Signing in everywhere else will end once the password changes.
          </p>
        </div>

        {!token ? (
          <div className="space-y-space-md">
            <p className="font-body-sm text-body-sm text-error" role="alert">
              This reset link is missing its token. Request a new one.
            </p>
            <Link href="/forgot-password" className="block text-center font-body-sm text-body-sm text-primary font-medium">
              Request a new link
            </Link>
          </div>
        ) : (
          <form action={resetAction} className="space-y-space-md">
            <input type="hidden" name="token" value={token} />

            {error && (
              <div className="p-space-sm bg-error/10 text-error rounded-lg font-body-sm text-body-sm" role="alert">
                {error}
              </div>
            )}

            <Input
              label="New password"
              name="password"
              type="password"
              autoComplete="new-password"
              required
              placeholder="At least 8 characters"
              leftIcon={<span className="material-symbols-outlined text-[20px]">lock</span>}
            />

            <Input
              label="Confirm new password"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              placeholder="Repeat the password"
              leftIcon={<span className="material-symbols-outlined text-[20px]">lock_reset</span>}
            />

            <Button type="submit" fullWidth size="lg">
              Save new password
            </Button>
          </form>
        )}
      </Card>
    </PageShell>
  );
}
