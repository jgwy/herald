// Shared by connection cards: remove a scene's saved connection.
import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { useAsync } from '../hooks';
import { Badge, Button, Checkbox, ErrorNote, Field, Loading, Note, SecretField, secretSaved, useBusy } from '../components/ui';
import { ConnectorCard, lines } from './ConnectorCard';

export function RevokeButton({ space, kind, onDone }: { space: string; kind: string; onDone: () => void }) {
  const { run } = useApp();
  return (
    <Button
      variant="danger"
      onClick={async () => {
        if (!window.confirm('撤销后这个连接立即停用，保存的密钥会被删除。确定吗？')) return;
        if (await run(() => api.revokeConfig(space, kind), '凭据已撤销')) onDone();
      }}
    >
      撤销凭据
    </Button>
  );
}
