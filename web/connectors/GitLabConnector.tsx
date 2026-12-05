import { api } from '../api';
import { useApp } from '../context';
import { useAsync } from '../hooks';
import { Button, Checkbox, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy } from '../components/ui';
import { ConnectorCard } from './ConnectorCard';
import { RevokeButton } from './RevokeButton';
import { brand } from '../brand';

/** Company GitLab: issues, MRs, pipelines; merges and repo settings stay with people. */
export function GitLabConnector({ space }: { space: string }) {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'gitlab'), [space]);
  const [busy, wrap] = useBusy();
  return (
    <ConnectorCard
      space={space}
      connector="gitlab"
      description={`${brand.agent} 可读 issue、MR 和流水线，评论、开分支、提交和创建 MR；合并与仓库设置始终由人决定。`}
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <form
          className="form"
          key={JSON.stringify(config)}
          onSubmit={e => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const body: Record<string, unknown> = {
              baseUrl: String(f.get('baseUrl')).trim(),
              proxy: String(f.get('proxy') || '').trim(),
              enabled: f.get('enabled') === 'on',
            };
            const token = String(f.get('token') || '');
            if (token) body.token = token;
            void wrap(async () => {
              if (await run(() => api.saveConfig(space, 'gitlab', body), 'GitLab 已保存')) reload();
            });
          }}
        >
          <div className="form-grid">
            <Field label="GitLab 地址">
              <input name="baseUrl" type="url" required defaultValue={config.baseUrl || config.defaults?.baseUrl || ''} placeholder="https://gitlab.example.com" />
            </Field>
            <SecretField
              name="token"
              label="个人访问令牌"
              saved={secretSaved(config, 'token')}
              hint="建议只授予 api（或 read_api + write_repository）。"
            />
            <Field label="代理" hint="服务器在公司网络外时需要，支持 http:// 或 socks5h://。" wide>
              <input name="proxy" defaultValue={config.configured ? config.proxy || '' : config.defaults?.proxy ?? ''} />
            </Field>
          </div>
          <Checkbox name="enabled" label="允许本场景的任务使用 GitLab" defaultChecked={config.configured ? !!config.enabled : true} />
          <div className="button-row">
            <Button type="submit" busy={busy}>保存</Button>
            {config.configured && <RevokeButton space={space} kind="gitlab" onDone={reload} />}
          </div>
        </form>
      )}
    </ConnectorCard>
  );
}
