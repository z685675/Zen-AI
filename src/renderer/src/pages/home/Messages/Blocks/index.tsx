import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useAgentWorkspace } from '@renderer/context/AgentWorkspaceProvider'
import type { RootState } from '@renderer/store'
import { messageBlocksSelectors } from '@renderer/store/messageBlock'
import type { ImageMessageBlock, Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockType } from '@renderer/types/newMessage'
import { getMessageTimingStats } from '@renderer/utils/messageTiming'
import { isMainTextBlock, isMessageProcessing, isToolBlock, isVideoBlock } from '@renderer/utils/messageUtils/is'
import { isTodoWriteToolName } from '@renderer/utils/todoWrite'
import { AnimatePresence, motion, type Variants } from 'motion/react'
import React, { useMemo } from 'react'
import { shallowEqual, useSelector } from 'react-redux'
import styled from 'styled-components'

import BlockErrorFallback from './BlockErrorFallback'
import CitationBlock from './CitationBlock'
import CompactBlock from './CompactBlock'
import ErrorBlock from './ErrorBlock'
import FileBlock from './FileBlock'
import ImageBlock from './ImageBlock'
import InlineLiveStatus from './InlineLiveStatus'
import MainTextBlock from './MainTextBlock'
import NativeActivity, { collectNativeActivity } from './NativeActivity'
import ThinkingBlock from './ThinkingBlock'
import ToolBlock from './ToolBlock'
import ToolBlockGroup from './ToolBlockGroup'
import TranslationBlock from './TranslationBlock'
import VideoBlock from './VideoBlock'

const logger = loggerService.withContext('MessageBlockRenderer')

interface AnimatedBlockWrapperProps {
  children: React.ReactNode
  enableAnimation: boolean
}

const blockWrapperVariants: Variants = {
  visible: {
    opacity: 1,
    x: 0,
    transition: { duration: 0.3, type: 'spring', bounce: 0 }
  },
  hidden: {
    opacity: 0,
    x: 10
  },
  static: {
    opacity: 1,
    x: 0,
    transition: { duration: 0 }
  }
}

const AnimatedBlockWrapper: React.FC<AnimatedBlockWrapperProps> = ({ children, enableAnimation }) => {
  return (
    <motion.div
      className="block-wrapper"
      variants={blockWrapperVariants}
      initial={enableAnimation ? 'hidden' : 'static'}
      animate={enableAnimation ? 'visible' : 'static'}>
      <ErrorBoundary fallbackComponent={BlockErrorFallback}>{children}</ErrorBoundary>
    </motion.div>
  )
}

interface Props {
  blocks: string[] // 可以接收块ID数组或MessageBlock数组
  messageStatus?: Message['status']
  message: Message
  isStreaming?: boolean
}

const groupSimilarBlocks = (blocks: MessageBlock[]): (MessageBlock[] | MessageBlock)[] => {
  return blocks.reduce((acc: (MessageBlock[] | MessageBlock)[], currentBlock) => {
    if (currentBlock.type === MessageBlockType.IMAGE) {
      // 对于IMAGE类型，按连续分组
      const prevGroup = acc[acc.length - 1]
      if (Array.isArray(prevGroup) && prevGroup[0].type === MessageBlockType.IMAGE) {
        prevGroup.push(currentBlock)
      } else {
        acc.push([currentBlock])
      }
    } else if (currentBlock.type === MessageBlockType.VIDEO) {
      // 对于VIDEO类型，按相同filePath分组
      if (!isVideoBlock(currentBlock)) {
        logger.warn('Block type is VIDEO but failed type guard check', currentBlock)
        acc.push(currentBlock)
        return acc
      }
      const videoBlock = currentBlock
      const existingGroup = acc.find(
        (group) =>
          Array.isArray(group) &&
          group[0].type === MessageBlockType.VIDEO &&
          isVideoBlock(group[0]) &&
          group[0].filePath === videoBlock.filePath
      ) as MessageBlock[] | undefined

      if (existingGroup) {
        existingGroup.push(currentBlock)
      } else {
        acc.push([currentBlock])
      }
    } else if (currentBlock.type === MessageBlockType.TOOL) {
      // 对于TOOL类型，按连续分组
      const prevGroup = acc[acc.length - 1]
      if (Array.isArray(prevGroup) && prevGroup[0].type === MessageBlockType.TOOL) {
        prevGroup.push(currentBlock)
      } else {
        acc.push([currentBlock])
      }
    } else {
      acc.push(currentBlock)
    }
    return acc
  }, [])
}

const MessageBlockRenderer: React.FC<Props> = ({ blocks, message, isStreaming }) => {
  const nativeProgress = useAgentWorkspace() !== 'legacy'
  // 始终调用useSelector，避免条件调用Hook
  const renderedBlocks = useSelector(
    (state: RootState) =>
      blocks
        .map((blockId) => messageBlocksSelectors.selectById(state, blockId))
        .filter(
          (block): block is MessageBlock =>
            Boolean(block) &&
            (block?.type !== MessageBlockType.TOOL ||
              !isTodoWriteToolName(block.metadata?.rawMcpToolResponse?.tool?.name))
        ),
    shallowEqual
  )
  // 根据blocks类型处理渲染数据
  const compactNative = nativeProgress && message.role === 'assistant'
  const activityBlocks = collectNativeActivity(renderedBlocks)
  const groupedBlocks = useMemo(
    () =>
      groupSimilarBlocks(
        compactNative
          ? renderedBlocks.filter(
              (block) => block.type !== MessageBlockType.TOOL && block.type !== MessageBlockType.THINKING
            )
          : renderedBlocks
      ),
    [renderedBlocks, compactNative]
  )

  // Check if message is still processing
  const isProcessing = isStreaming ?? isMessageProcessing(message)

  return (
    <AnimatePresence mode="sync">
      {compactNative &&
        (activityBlocks.length > 0 || Boolean(message.providerMetadata?.opencodeSubagents?.tasks.length)) && (
          <AnimatedBlockWrapper key="native-activity" enableAnimation={false}>
            <NativeActivity
              blocks={activityBlocks}
              processing={isProcessing}
              elapsedMs={getMessageTimingStats(message).elapsedMs}
              subagents={message.providerMetadata?.opencodeSubagents?.tasks}
            />
          </AnimatedBlockWrapper>
        )}
      {groupedBlocks.map((block) => {
        if (Array.isArray(block)) {
          const groupKey = block.map((b) => b.id).join('-')

          if (block[0].type === MessageBlockType.IMAGE) {
            if (block.length === 1) {
              return (
                <AnimatedBlockWrapper key={groupKey} enableAnimation={message.status.includes('ing')}>
                  <ImageBlock key={block[0].id} block={block[0]} isSingle={true} />
                </AnimatedBlockWrapper>
              )
            }
            // 多张图片使用 ImageBlockGroup 包装
            return (
              <AnimatedBlockWrapper key={groupKey} enableAnimation={message.status.includes('ing')}>
                <ImageBlockGroup count={block.length}>
                  {block.map((imageBlock) => (
                    <ImageBlock key={imageBlock.id} block={imageBlock as ImageMessageBlock} isSingle={false} />
                  ))}
                </ImageBlockGroup>
              </AnimatedBlockWrapper>
            )
          } else if (block[0].type === MessageBlockType.VIDEO) {
            // 对于相同路径的video，只渲染第一个
            if (!isVideoBlock(block[0])) {
              logger.warn('Expected video block but got different type', block[0])
              return null
            }
            const firstVideoBlock = block[0]
            return (
              <AnimatedBlockWrapper key={groupKey} enableAnimation={message.status.includes('ing')}>
                <VideoBlock key={firstVideoBlock.id} block={firstVideoBlock} />
              </AnimatedBlockWrapper>
            )
          } else if (block[0].type === MessageBlockType.TOOL) {
            // 对于连续的TOOL，使用分组显示
            if (block.length === 1) {
              // 单个工具调用，直接渲染
              if (!isToolBlock(block[0])) {
                logger.warn('Expected tool block but got different type', block[0])
                return null
              }
              return (
                <AnimatedBlockWrapper key={groupKey} enableAnimation={message.status.includes('ing')}>
                  <ToolBlock key={block[0].id} block={block[0]} />
                </AnimatedBlockWrapper>
              )
            }
            // 多个工具调用，使用分组组件
            const toolBlocks = block.filter(isToolBlock)
            // Use first block ID as stable key to prevent remounting when new blocks are added
            const stableGroupKey = `tool-group-${toolBlocks[0].id}`
            return (
              <AnimatedBlockWrapper key={stableGroupKey} enableAnimation={message.status.includes('ing')}>
                <ToolBlockGroup blocks={toolBlocks} />
              </AnimatedBlockWrapper>
            )
          }
          return null
        }

        let blockComponent: React.ReactNode = null

        switch (block.type) {
          case MessageBlockType.UNKNOWN:
            break
          case MessageBlockType.MAIN_TEXT:
          case MessageBlockType.CODE: {
            if (!isMainTextBlock(block)) {
              logger.warn('Expected main text block but got different type', block)
              break
            }
            const mainTextBlock = block
            // Find the associated citation block ID from the references
            const citationBlockId = mainTextBlock.citationReferences?.[0]?.citationBlockId

            blockComponent = (
              <MainTextBlock
                key={block.id}
                block={mainTextBlock}
                // Pass only the ID string
                citationBlockId={citationBlockId}
                role={message.role}
              />
            )
            break
          }
          case MessageBlockType.IMAGE:
            blockComponent = <ImageBlock key={block.id} block={block} />
            break
          case MessageBlockType.FILE:
            blockComponent = <FileBlock key={block.id} block={block} />
            break
          case MessageBlockType.TOOL:
            blockComponent = <ToolBlock key={block.id} block={block} />
            break
          case MessageBlockType.CITATION:
            blockComponent = <CitationBlock key={block.id} block={block} />
            break
          case MessageBlockType.ERROR:
            blockComponent = <ErrorBlock key={block.id} block={block} message={message} />
            break
          case MessageBlockType.THINKING:
            blockComponent = <ThinkingBlock key={block.id} block={block} />
            break
          case MessageBlockType.TRANSLATION:
            blockComponent = <TranslationBlock key={block.id} block={block} />
            break
          case MessageBlockType.VIDEO:
            blockComponent = <VideoBlock key={block.id} block={block} />
            break
          case MessageBlockType.COMPACT:
            blockComponent = <CompactBlock key={block.id} block={block} />
            break
          default:
            logger.warn('Unsupported block type in MessageBlockRenderer:', (block as any).type, block)
            break
        }

        return (
          <AnimatedBlockWrapper key={block.id} enableAnimation={message.status.includes('ing')}>
            {blockComponent}
          </AnimatedBlockWrapper>
        )
      })}
      {isProcessing && message.role === 'assistant' && (
        <AnimatedBlockWrapper key="inline-live-status" enableAnimation={false}>
          <InlineLiveStatus
            message={message}
            blocks={renderedBlocks}
            subagents={message.providerMetadata?.opencodeSubagents?.tasks}
          />
        </AnimatedBlockWrapper>
      )}
    </AnimatePresence>
  )
}

export default React.memo(MessageBlockRenderer)

const ImageBlockGroup = styled.div<{ count: number }>`
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  max-width: 100%;
`
