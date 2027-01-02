// Dashboard part of the reference team portal extension.
// Demonstrates custom theme CSS variables, navigation overrides, a custom page route, and onboarding steps.
import {createTranslator, useLocale, Card, Empty, Facts, useApp, type ExtensionWeb} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);

function PortalPage() {
  useLocale();
  const { state } = useApp();
  const count = state.extensions?.['example-team-portal']?.announcements ?? 0;
  return (
    <Card title={tr('title')} subtitle={tr('subtitle')}>
      <Facts
        items={[
          [tr('announcements'), count],
          [tr('timezone'), state.runtime?.timezone || '—'],
          [tr('spaces'), state.spaces.length],
        ]}
      />
      {count === 0 && (
        <Empty title={tr('empty')}>
          {tr('send')} <code>{tr('example')}</code> {tr('store')}
        </Empty>
      )}
    </Card>
  );
}

export default {
  theme: {
    cssVars: {
      '--accent': '#2563eb',
    },
    get tagline() { return tr('tagline'); },
  },
  navOverrides: {
    rename: {
      get overview() { return tr('home'); },
    },
  },
  pages: [
    {
      id: 'portal',
      get label() { return tr('portal'); },
      component: PortalPage,
      order: 50,
    },
  ],
  onboardingSteps: [
    {
      id: 'portal-first-announcement',
      get title() { return tr('publish'); },
      get description() { return tr('hint'); },
      done: (state) => Number(state.extensions?.['example-team-portal']?.announcements || 0) > 0,
      get actionLabel() { return tr('open'); },
      actionPath: 'portal',
    },
  ],
} satisfies ExtensionWeb;
