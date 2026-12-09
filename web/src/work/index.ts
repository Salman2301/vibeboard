// Work pages (Issues & PRs): what the board mounts on a work page.
//   <TopBar actions={<WorkTopBar slug page board />} />     Issue / PR / branch + Git / Files / T3 / Edit scope,
//                                                           the status banner under the bar, phones: one "Change" sheet
//   {empty && <WorkEmpty slug page board />}               the canvas overlay when the scope is empty
//   <ScopeEditor slug page open onClose />                  Edit scope (WorkTopBar renders one too, for its own button)
//   openWorkThread(n)                                      the page's thread, in the board's side panel
export { WorkTopBar, type WorkPageProps } from "./WorkTopBar";
export { WorkEmpty } from "./WorkEmpty";
export { ScopeEditor, type ScopeEditorProps } from "./ScopeEditor";
export { openWorkThread } from "./drawer";
export { openScope, openFiles } from "./panels";
export { FilesPanel } from "./FilesPanel";
