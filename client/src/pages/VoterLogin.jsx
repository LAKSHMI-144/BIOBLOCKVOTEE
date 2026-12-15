import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import PublicHeader from '../components/PublicHeader'
import { useVoter } from '../voterContext'
import { useT } from '../i18n/i18nContext'

export default function VoterLogin() {
  const { t } = useT()
  const nav = useNavigate()
  const { logout } = useVoter()

  useEffect(() => {
    logout()
    nav('/voter/authenticate', { replace: true })
  }, [logout, nav])

  return (
    <>
      <PublicHeader />
      <div className="bb-center">
        <div className="card bb-form">
          <h2>{t('login.title')}</h2>
          <p className="hint" style={{ fontSize: 14 }}>{t('login.hint')}</p>
          <p>{t('login.verifying')}</p>
        </div>
      </div>
    </>
  )
}
