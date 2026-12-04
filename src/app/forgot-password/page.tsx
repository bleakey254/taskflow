import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requestPasswordReset } from '@/actions/auth';
import { PageShell } from '@/components/layout';
import { Card } from '@/components/layout';
import { Button } from '@/components/layout';
import { Input } from '@/components/layout';

export const metadata = {
  title: 'Forgot Password - TaskFlow',
  description: 'Request a password reset link',
};

export default async function ForgotPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ sent?: string; error?: string }>;
}) {
  const { sent, error } = await searchParams;

  const requestAction = async (formData: FormData) => {
    'use server';

    try {
      await requestPasswordReset(undefined, formData);
    } catch (err) {
      // requestPasswordReset ends in redirect(), which signals by throwing.
      const digest = (err as { digest?: unknown })?.digest;
      if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) {
        throw err;
      }

      const message = err instanceof Error ? err.message : 'Could not start a password reset';
      redirect(`/forgot-password?error=${encodeURIComponent(message)}`);
    }
  };

  return (
    <PageShell fullWidth className="flex items-center justify-center min-h-screen py-space-2xl">
      <Card variant="elevated" padding="lg" className="w-full max-w-md">
        <div className="text-center mb-space-lg">
          <Link href="/" className="inline-flex items-center gap-space-sm mb-space-md" data-path="find-tasks">
            <img alt="TaskFlow Logo" className="h-8 w-auto object-contain" src="/taskflow-logo.svg" />
            <span className="font-headline-sm text-headline-sm text-on-surface tracking-tight font-bold">TaskFlow</span>
          </Link>
          <h1 className="font-headline-xl text-headline-xl text-on-surface font-extrabold">Reset your password</h1>
          <p className="font-body-md text-body-md text-on-surface-variant mt-space-xs">
            Enter the email on your account and we will send a reset link.
          </p>
        </div>

        {sent ? (
          <div className="space-y-space-md" role="status">
            <div className="p-space-sm bg-secondary/10 text-secondary rounded-lg font-body-sm text-body-sm">
              If that address belongs to an account, a reset link is on its way. The link expires in one hour.
            </div>
            <Link href="/login" className="block text-center font-body-sm text-body-sm text-primary font-medium">
              Back to sign in
            </Link>
          </div>
        ) : (
          <form action={requestAction} className="space-y-space-md">
            {error && (
              <div className="p-space-sm bg-error/10 text-error rounded-lg font-body-sm text-body-sm" role="alert">
                {error}
              </div>
            )}

            <Input
              label="Email address"
              name="email"
              type="email"
              autoComplete="email"
              required
              placeholder="you@example.com"
              leftIcon={<span className="material-symbols-outlined text-[20px]">email</span>}
            />

            <Button type="submit" fullWidth size="lg">
              Send reset link
            </Button>

            <p className="text-center font-body-sm text-body-sm text-on-surface-variant">
              <Link href="/login" className="font-medium text-primary hover:text-primary/80">
                Back to sign in
              </Link>
            </p>
          </form>
        )}
      </Card>
    </PageShell>
  );
}
