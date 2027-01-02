// Shared by connection cards: remove a scene's saved connection.
import { api } from '../api';
import { useApp } from '../context';
import { Button } from '../components/ui';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

export function RevokeButton({ space, kind, onDone }: { space: string; kind: string; onDone: () => void }) {
  const { run } = useApp();
  return (
    <Button
      variant="danger"
      onClick={async () => {
        if (!window.confirm(tr('confirmRevokeCredentials'))) return;
        if (await run(() => api.revokeConfig(space, kind), tr('credentialsRevoked'))) onDone();
      }}
    >
      {tr('revokeCredentials')}
    </Button>
  );
}
