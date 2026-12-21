import { useState, useRef, useEffect } from 'react'
import Webcam from 'react-webcam'
import axios from 'axios'
import { useNavigate, Navigate } from 'react-router-dom'
import { useVoter } from '../voterContext'
import { useT } from '../i18n/i18nContext'
import { API, apiError, bearer } from '../api'
import { displayCandidateName, displayConstituencyName } from '../lib/adminFormat'

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

// mode 'auth': face verification only, then on to the voter dashboard.
// mode 'vote': candidate selection + confirmation (requires a verified voter).
export default function Vote({ mode = 'auth' }) {
  const { t } = useT()
  const nav = useNavigate()
  const webcamRef = useRef(null)
  const streamRef = useRef(null)
  const busy = useRef(false)
  const autoAttemptRef = useRef(false)
  const attemptsRef = useRef(0)
  const { voter, setVoter, token, setToken, setReceipt: saveReceipt, logout } = useVoter()
  const [step, setStep] = useState(mode === 'vote' ? 'vote' : 'auth')
  const [candidates, setCandidates] = useState([])
  const [election, setElection] = useState(null)
  const [ballot, setBallot] = useState(null)         // { name, state } of the voter's constituency
  const [noBallot, setNoBallot] = useState(false)
  const [selected, setSelected] = useState('')
  const [msg, setMsg] = useState(null)
  const [loading, setLoading] = useState(false)
  const [receipt, setReceipt] = useState(null)
  const [cameraReady, setCameraReady] = useState(false)
  const [livenessState, setLivenessState] = useState('camera_waiting')
  const [cameraKey, setCameraKey] = useState(0)
  const [activeChallenge, setActiveChallenge] = useState('')
  const [elapsed, setElapsed] = useState(null)
  const [liveMs, setLiveMs] = useState(null)

  useEffect(() => () => {
    const stream = streamRef.current
    stream?.getTracks().forEach(track => track.stop())
    streamRef.current = null
  }, [])

  useEffect(() => {
    if (mode !== 'vote') return
    // The ballot is built by the server from this voter's own constituency; it needs the face-verification session token.
    axios.get(`${API}/votes/candidates`, bearer(token)).then(r => { setCandidates(r.data.candidates || []); setBallot(r.data.constituency || null) })
      .catch(e => {
        const er = apiError(e, t)
        if (er.code === 'VOTER_SESSION') { logout(); nav('/voter/login'); return }
        setNoBallot(er.code === 'NO_CONSTITUENCY'); setMsg({ type: 'error', text: er.message || t('vote.loadFailed') })
      })
    axios.get(`${API}/votes/election`).then(r => setElection(r.data)).catch(() => {})
  }, [mode])  // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (mode === 'auth' && cameraReady && !autoAttemptRef.current) {
      autoAttemptRef.current = true
      authenticate()
    }
  }, [mode, cameraReady]) // eslint-disable-line react-hooks/exhaustive-deps

  const fail = (text) => setMsg({ type: 'error', text })

  const stopCamera = () => {
    const stream = streamRef.current || webcamRef.current?.video?.srcObject
    stream?.getTracks().forEach(track => track.stop())
    streamRef.current = null
  }

  const resetVerification = () => {
    busy.current = false
    setLoading(false)
    setMsg(null)
    setActiveChallenge('')
    autoAttemptRef.current = false
    if (!cameraReady) {
      stopCamera()
      streamRef.current = null
      setLivenessState('camera_waiting')
      setCameraKey(key => key + 1)
      return
    }
    setLivenessState('camera_ready')
  }

  async function authenticate() {
    if (busy.current) return
    if (!cameraReady) {
      setLivenessState('service_error')
      return fail(t('auth.cameraError'))
    }

    busy.current = true
    let retryNow = false
    setLoading(true)
    setMsg(null)
    setElapsed(null)
    const startedAt = performance.now()
    setActiveChallenge('')
    setLivenessState('checking_liveness')

    try {
      const challengeRes = await axios.post(`${API}/voters/liveness-challenge`)
      const { challenge_token: challengeToken, actions, frame_count: frameCount } = challengeRes.data
      const challengeAction = actions?.[0]
      if (!challengeToken || !Array.isArray(actions) || actions.length !== 1 || !['blink', 'turn_left', 'turn_right'].includes(challengeAction) || ![12, 16, 24].includes(frameCount)) {
        const error = new Error(t('auth.challengeInvalid'))
        error.code = 'CHALLENGE_INVALID'
        throw error
      }

      const frames = []
      const capture = () => {
        const screenshot = webcamRef.current?.getScreenshot()
        if (!screenshot) {
          const error = new Error(t('auth.cameraError'))
          error.code = 'CAMERA_CAPTURE_ERROR'
          throw error
        }
        frames.push(screenshot.split(',')[1])
      }
      capture()
      await delay(80)
      capture()
      setActiveChallenge(challengeAction)
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      for (let frame = 0; frame < frameCount - 4; frame += 1) {
        await delay(270)
        capture()
      }
      await delay(120)
      capture()
      await delay(80)
      capture()

      if (frames.length !== frameCount) {
        const error = new Error(t('auth.challengeInvalid'))
        error.code = 'CHALLENGE_INVALID'
        throw error
      }

      const liveRes = await axios.post(`${API}/voters/check-liveness`, {
        challenge_token: challengeToken,
        frames
      })
      const identityFrameIndex = liveRes.data?.identity_frame_index
      if (!liveRes.data?.success || liveRes.data.liveness_passed !== true || !liveRes.data.liveness_token || !Number.isInteger(identityFrameIndex) || identityFrameIndex < 0 || identityFrameIndex >= frames.length) {
        const error = new Error(liveRes.data?.message || t('auth.blinkNotDetected'))
        error.response = { status: 403, data: liveRes.data }
        throw error
      }

      setActiveChallenge('')
      if (liveRes.data?.elapsed_ms) setLiveMs((liveRes.data.elapsed_ms / 1000).toFixed(1))
      setLivenessState('liveness_passed')
      await delay(250)
      setLivenessState('recognizing_face')

      const res = await axios.post(`${API}/voters/authenticate`, {
        liveness_token: liveRes.data.liveness_token,
        image: frames[identityFrameIndex]
      }, { timeout: 65000 })

      if (!res.data?.success || res.data.liveness_passed !== true || !res.data.session_token || !res.data.voter_id) {
        const error = new Error(res.data?.message || t('auth.faceNotRecognized'))
        error.response = { status: 403, data: { ...res.data, code: res.data?.code || 'IDENTITY_FAILED' } }
        throw error
      }

      setLivenessState('face_recognized')
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1)
      setElapsed(seconds)
      setMsg({ type: 'success', text: `${t('auth.success')} (${seconds} s)` })
      setVoter({ id: res.data.voter_id, name: res.data.voter_name })
      setToken(res.data.session_token)
      stopCamera()
      await delay(500)
      nav('/voter/dashboard')
    } catch (e) {
      setActiveChallenge('')
      const data = e.response?.data
      const code = data?.code

      if (e.code === 'CAMERA_CAPTURE_ERROR' || !e.response || e.response.status >= 500 || code?.includes('SERVICE') || code === 'AI_ERROR') {
        setLivenessState('service_error')
      } else if (code === 'ALREADY_VOTED') {
        setLivenessState('already_voted')
      } else if (code === 'NOT_ELIGIBLE') {
        setLivenessState('not_eligible')
      } else if (code === 'VOTER_NOT_FOUND') {
        setLivenessState('voter_not_found')
      } else if (e.code === 'CHALLENGE_INVALID' || code?.includes('LIVENESS')) {
        setLivenessState('liveness_failed')
      } else if (data?.liveness_passed === true) {
        setLivenessState('identity_verification_failed')
      } else {
        setLivenessState('liveness_failed')
      }

      // A head turn that was not clear enough: retry once automatically instead of waiting for a click.
      if ((code === 'TURN_LEFT_NOT_DETECTED' || code === 'TURN_RIGHT_NOT_DETECTED') && attemptsRef.current < 2) {
        attemptsRef.current += 1
        retryNow = true
      }
      const knownError = code && t(`err.${code}`) !== `err.${code}` ? t(`err.${code}`) : null
      const errorMessage = e.code === 'CAMERA_CAPTURE_ERROR' || e.code === 'CHALLENGE_INVALID' ? e.message : apiError(e, t).message
      fail(knownError || data?.message || errorMessage)
    }

    busy.current = false
    setLoading(false)
    if (retryNow) setTimeout(authenticate, 400)
  }

  const castVote = async () => {
    if (busy.current) return
    if (!selected) return fail(t('vote.selectFirst'))
    const [cand_id, ...rest] = selected.split(':')
    if (!window.confirm(t('vote.confirm', { name: rest.join(':') }))) return
    busy.current = true; setLoading(true); setMsg(null)
    try {
      // No voter_id is sent: the server takes the voter from the session token.
      const res = await axios.post(`${API}/votes/cast`, { candidate_id: parseInt(cand_id) }, bearer(token))
      setReceipt(res.data); saveReceipt(res.data); setStep('done')
    } catch (e) {
      const er = apiError(e, t)
      if (er.code === 'VOTER_SESSION') { logout(); nav('/voter/login'); return }
      fail(er.message)
      if (er.code === 'VOTING_CLOSED') setElection(el => ({ ...(el || {}), open: false }))
    }
    busy.current = false; setLoading(false)
  }

  if (mode === 'vote' && (!voter || !token)) return <Navigate to="/voter/authenticate" replace />

  const closed = election && election.open === false
  const livenessDone = ['liveness_passed', 'recognizing_face', 'face_recognized'].includes(livenessState)
  const authStatusText = msg?.text || [
    t(`auth.status.${livenessState}`),
    activeChallenge && t(`auth.challenge.${activeChallenge}`)
  ].filter(Boolean).join(' · ')
  return (
    <div className="page">
      <h2 className="title">{step === 'auth' ? `🔐 ${t('auth.title')}` : step === 'vote' ? `🗳️ ${t('vote.title')}` : `✅ ${t('vote.doneTitle')}`}</h2>
      {step === 'auth' && (
        <div className="card center">
          <p className="hint">{t('auth.hint')}</p>
          <Webcam
            key={cameraKey}
            ref={webcamRef}
            screenshotFormat="image/jpeg"
            screenshotQuality={0.6}
            screenshotWidth={480}
            width={300}
            videoConstraints={{ facingMode: 'user', width: 640, height: 480 }}
            className="webcam"
            onUserMedia={stream => {
              streamRef.current = stream
              setCameraReady(true)
              setLivenessState('camera_ready')
            }}
            onUserMediaError={error => {
              const errorName = error?.name
              setCameraReady(false)
              setLivenessState('service_error')
              fail(errorName === 'NotAllowedError' || errorName === 'PermissionDeniedError'
                ? t('auth.cameraDenied')
                : errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError'
                  ? t('auth.cameraUnavailable')
                  : t('auth.cameraError'))
            }}
          />
          <p className={`msg auth-status ${msg?.type || (['liveness_failed', 'identity_verification_failed', 'service_error', 'already_voted', 'not_eligible', 'voter_not_found'].includes(livenessState) ? 'error' : livenessState === 'liveness_passed' || livenessState === 'face_recognized' ? 'success' : 'info')}`} role={msg?.type === 'error' ? 'alert' : 'status'}>
            {authStatusText}
          </p>
          <ul className="auth-steps" style={{ listStyle: 'none', padding: 0, margin: '10px 0', textAlign: 'left', fontSize: 15, lineHeight: 1.9 }}>
            {[
              [t('auth.step.face'), livenessDone ? 'done' : livenessState === 'checking_liveness' ? 'run' : 'wait'],
              [t('auth.step.liveness') + (livenessDone && liveMs ? ` (${liveMs} s)` : ''), livenessDone ? 'done' : livenessState === 'checking_liveness' ? 'run' : 'wait'],
              [t('auth.step.recognition'), livenessState === 'face_recognized' ? 'done' : livenessState === 'recognizing_face' ? 'run' : 'wait']
            ].map(([label, state]) => (
              <li key={label} style={{ color: state === 'done' ? '#3ddc84' : state === 'run' ? '#ffd24d' : '#8a97a6' }}>
                {state === 'done' ? '✅' : state === 'run' ? '⏳' : '○'} {label}
              </li>
            ))}
          </ul>
          <button className="btn primary" style={{ width: '100%', padding: 14, fontSize: 16 }} onClick={msg ? (cameraReady ? authenticate : resetVerification) : authenticate} disabled={loading || (!cameraReady && !msg)}>{loading ? t('auth.verifying') : msg ? t('auth.retry') : `🔐 ${t('auth.verify')}`}</button>
          <button className="btn secondary" onClick={() => nav('/voter/login')} disabled={loading}>{t('common.back')}</button>
        </div>
      )}
      {step === 'vote' && (
        <div className="card">
          <p className="hint" style={{ marginBottom: 12 }}>{t('vote.voter', { name: voter?.name, id: voter?.id })}</p>
          {closed && <p className="msg error" role="alert" style={{ textAlign: 'left' }}>{t('vote.closed')}</p>}
          {ballot && <p className="hint" style={{ marginBottom: 12 }}>{t('vote.ballotFor', { constituency: displayConstituencyName(ballot.name), state: ballot.state })}</p>}
          <div className="bb-inline-note" role="note" style={{ marginBottom: 14 }}>
            Academic Lok Sabha election simulation only. Candidate names and party allocations are fictional demo placeholders, not official nominations. You are choosing a Member of Parliament candidate for this constituency; government formation and the Prime Minister are determined by the Lok Sabha majority.
          </div>
          <h3 style={{ marginBottom: 12 }}>Choose one Lok Sabha candidate</h3>
          {candidates.length === 0 && !noBallot && <p className="hint">{t('vote.noCandidates')}</p>}
          {candidates.map(c => (
            <label key={c.candidate_id} className="cand-option">
              <input type="radio" name="cand" value={`${c.candidate_id}:${displayCandidateName(c.name)}`} disabled={closed} onChange={e => setSelected(e.target.value)} style={{ width: 18, height: 18 }} />
              <div>
                <span className="cand-name">{c.symbol} {displayCandidateName(c.name)}</span>
                <span className="cand-party">{c.party}{c.party_abbr && c.party_abbr !== c.party ? ` (${c.party_abbr})` : ''}</span>
              </div>
            </label>
          ))}
          <div className="btn-row">
            <button className="btn primary" onClick={castVote} disabled={loading || closed || candidates.length === 0}>{loading ? t('vote.submitting') : `✅ ${t('vote.submit')}`}</button>
            <button className="btn secondary" onClick={() => nav('/voter/dashboard')} disabled={loading}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
      {step === 'done' && (
        <div className="card center">
          <div className="big-icon">✅</div>
          <h3 style={{ color: '#00dd00' }}>{t('vote.doneTitle')}</h3>
          <div className="receipt">
            <p>🔗 {t('vote.blockHash')}: <code>{receipt?.block_hash?.substring(0, 35)}...</code></p>
            <p>🔒 {t('vote.voterHash')}: <code>{receipt?.voter_hash?.substring(0, 35)}...</code></p>
            <p>📦 {t('vote.blockIndex')}: <code>#{receipt?.block_index}</code></p>
            <p className="hint" style={{ marginTop: 8 }}>{t('vote.doneHint')}</p>
          </div>
          <button className="btn primary" onClick={() => nav('/voter/dashboard')}>{t('vote.toDashboard')}</button>
        </div>
      )}
      {msg && mode !== 'auth' && <p className={`msg ${msg.type}`} role={msg.type === 'error' ? 'alert' : 'status'}>{msg.text}</p>}
    </div>
  )
}
