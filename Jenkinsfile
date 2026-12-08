// Єдиний CI К-2 (Jenkins, збірки в k3s) — спільний пайплайн TacticalDevsBattalion/k2-jenkins-lib (vars/k2App.groovy).
// PR: Semgrep → образ → Trivy → перевірка шаблону деплою. main: + push у Nexus, SBOM, деплой.
// Semgrep поки лише звітує (semgrepBlock: false) — після розбору знахідок увімкнути блокування; тести — наступним кроком.
@Library('k2') _
k2App(
  image: 'purchase',
  namespace: 'gov',
  service: 'purchase',
  version: '1.0',
  semgrep: 'p/default p/secrets p/dockerfile p/javascript p/typescript p/nodejs',
  semgrepBlock: false,
  submodules: true,   // packages/k2-styles
)
