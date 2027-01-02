import {Card, defineWebExtension, orgLabel, useExtensionState, useExtensionText, extensionText} from '@herald/sdk/web';

function Portal() {
 const data = useExtensionState<{spaces: number}>('team-portal');
 const tr = useExtensionText('team-portal');
 return <Card title={orgLabel()}>{tr('spaces', {count:data?.spaces ?? 0})}</Card>;
}

export default defineWebExtension({
 locales: {
  en: {title:'Team portal', spaces:'Visible spaces: {count}'},
  'zh-CN': {title:'团队门户', spaces:'可访问的工作空间：{count}'},
 },
 pages: [{id: 'team-portal', get label(){return extensionText('team-portal','title');}, component: Portal}],
});
